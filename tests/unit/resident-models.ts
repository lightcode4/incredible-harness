import { createSpy, expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  ResidentModelManager,
  type ResidentHandle,
} from "../../src/agent/providers/resident-models.ts";

/**
 * The resident model pool — the piece that makes local models feel faster than
 * Ollama: a model stays warm across requests and sessions, reused with zero
 * startup cost, while a resident-count cap, a RAM budget, and an idle TTL
 * reclaim parked servers under pressure. An actively-leased server is never
 * evicted. Every assertion here runs with an injected clock and fake launchers,
 * so no real subprocess is ever spawned.
 */
export function register(th: TestHarness): void {
  /** A fake `llama-server` launcher that counts launches and records stops. */
  function fakeModel(baseUrl: string) {
    const stop = createSpy<[], void>();
    let launches = 0;
    const launch = async (): Promise<ResidentHandle> => {
      launches++;
      return { baseUrl, stop };
    };
    return { launch, stop, launches: () => launches };
  }

  function mgr(opts: Partial<ConstructorParameters<typeof ResidentModelManager>[0]> = {}) {
    const clock = { t: 0 };
    const m = new ResidentModelManager({
      now: () => clock.t,
      // Default: generous so only the behaviour under test gates eviction.
      maxResident: 10,
      memoryBudgetBytes: 1_000_000,
      idleTtlMs: 60_000,
      totalMemBytes: () => 1_000_000,
      ...opts,
    });
    return { m, clock };
  }

  th.test("resident pool — a reused model launches once and shares one server", async () => {
    const { m } = mgr();
    const a = fakeModel("http://127.0.0.1:1111");

    const lease1 = await m.acquire({ key: "A", modelSizeBytes: 10, launch: a.launch });
    const lease2 = await m.acquire({ key: "A", modelSizeBytes: 10, launch: a.launch });

    expect(a.launches()).toBe(1); // second acquire reused the warm server
    expect(lease1.baseUrl).toBe("http://127.0.0.1:1111");
    expect(lease2.baseUrl).toBe("http://127.0.0.1:1111");
    expect(m.list().length).toBe(1);
    expect(m.list()[0]!.refCount).toBe(2);

    await m.shutdown();
  });

  th.test("resident pool — concurrent cold acquires still launch only once", async () => {
    const { m } = mgr();
    const a = fakeModel("http://127.0.0.1:2222");
    const [l1, l2] = await Promise.all([
      m.acquire({ key: "A", launch: a.launch }),
      m.acquire({ key: "A", launch: a.launch }),
    ]);
    expect(a.launches()).toBe(1);
    expect(l1.baseUrl).toBe(l2.baseUrl);
    await m.shutdown();
  });

  th.test("resident pool — release parks the server warm; re-acquire reuses it, no restart", async () => {
    const { m } = mgr();
    const a = fakeModel("http://127.0.0.1:3333");

    const lease = await m.acquire({ key: "A", launch: a.launch });
    lease.release(); // default: park warm
    expect(a.stop.calls.length).toBe(0); // NOT torn down
    expect(m.list().length).toBe(1);
    expect(m.list()[0]!.refCount).toBe(0);

    const again = await m.acquire({ key: "A", launch: a.launch });
    expect(a.launches()).toBe(1); // reused, zero startup
    expect(again.baseUrl).toBe("http://127.0.0.1:3333");

    await m.shutdown();
  });

  th.test("resident pool — release({evict:true}) frees RAM once no lease remains", async () => {
    const { m } = mgr();
    const a = fakeModel("http://127.0.0.1:4444");

    const l1 = await m.acquire({ key: "A", launch: a.launch });
    const l2 = await m.acquire({ key: "A", launch: a.launch });

    l1.release({ evict: true });
    expect(a.stop.calls.length).toBe(0); // l2 still holds it — must stay up
    expect(m.list().length).toBe(1);

    l2.release({ evict: true });
    expect(a.stop.calls.length).toBe(1); // last holder gone -> torn down now
    expect(m.list().length).toBe(0);

    // A fresh acquire relaunches because it was evicted, not parked.
    const l3 = await m.acquire({ key: "A", launch: a.launch });
    expect(a.launches()).toBe(2);
    l3.release({ evict: true });
    await m.shutdown();
  });

  th.test("resident pool — resident cap LRU-evicts the oldest parked server", async () => {
    const { m, clock } = mgr({ maxResident: 2 });
    const a = fakeModel("a");
    const b = fakeModel("b");
    const c = fakeModel("c");

    clock.t = 1;
    (await m.acquire({ key: "A", launch: a.launch })).release(); // parked, lastUsed=1
    clock.t = 2;
    (await m.acquire({ key: "B", launch: b.launch })).release(); // parked, lastUsed=2
    clock.t = 3;
    // Third distinct model exceeds maxResident=2 -> evict LRU parked (A).
    const lc = await m.acquire({ key: "C", launch: c.launch });

    expect(a.stop.calls.length).toBe(1); // A evicted (oldest parked)
    expect(b.stop.calls.length).toBe(0);
    expect(c.stop.calls.length).toBe(0);
    const keys = m.list().map((e) => e.key).sort();
    expect(keys.join(",")).toBe("B,C");

    lc.release();
    await m.shutdown();
  });

  th.test("resident pool — an actively-leased server is never evicted for the cap", async () => {
    const { m, clock } = mgr({ maxResident: 1 });
    const a = fakeModel("a");
    const b = fakeModel("b");

    clock.t = 1;
    const leaseA = await m.acquire({ key: "A", launch: a.launch }); // held, not released
    clock.t = 2;
    const leaseB = await m.acquire({ key: "B", launch: b.launch }); // over cap, but A is in use

    // A cannot be evicted while leased, so both run despite maxResident=1.
    expect(a.stop.calls.length).toBe(0);
    expect(b.launches()).toBe(1);
    expect(m.list().length).toBe(2);

    leaseA.release();
    leaseB.release();
    await m.shutdown();
  });

  th.test("resident pool — the RAM budget evicts parked models to fit a new one", async () => {
    const { m } = mgr({ maxResident: 10, memoryBudgetBytes: 150 });
    const a = fakeModel("a");
    const b = fakeModel("b");

    (await m.acquire({ key: "A", modelSizeBytes: 100, launch: a.launch })).release(); // parked, 100B
    // B (100B) would make 200B > 150B budget -> evict parked A to fit.
    const lb = await m.acquire({ key: "B", modelSizeBytes: 100, launch: b.launch });

    expect(a.stop.calls.length).toBe(1);
    expect(m.list().map((e) => e.key)).toContain("B");
    expect(m.list().map((e) => e.key)).not.toContain("A");

    lb.release();
    await m.shutdown();
  });

  th.test("resident pool — a model over budget still launches when nothing is evictable", async () => {
    const { m } = mgr({ maxResident: 10, memoryBudgetBytes: 150 });
    const a = fakeModel("a");
    const b = fakeModel("b");

    const la = await m.acquire({ key: "A", modelSizeBytes: 100, launch: a.launch }); // HELD
    // B wants 100B; budget is 150B and A is leased (not evictable) -> launch anyway.
    const lb = await m.acquire({ key: "B", modelSizeBytes: 100, launch: b.launch });

    expect(a.stop.calls.length).toBe(0);
    expect(b.launches()).toBe(1);
    expect(m.list().length).toBe(2);

    la.release();
    lb.release();
    await m.shutdown();
  });

  th.test("resident pool — the idle sweep evicts only parked servers past the TTL", async () => {
    const { m, clock } = mgr({ idleTtlMs: 1000 });
    const idle = fakeModel("idle");
    const busy = fakeModel("busy");

    clock.t = 0;
    (await m.acquire({ key: "idle", launch: idle.launch })).release(); // parked at t=0
    const busyLease = await m.acquire({ key: "busy", launch: busy.launch }); // still leased

    clock.t = 1500; // past the 1000ms TTL
    (m as unknown as { sweepIdle: () => void }).sweepIdle();

    expect(idle.stop.calls.length).toBe(1); // parked + stale -> evicted
    expect(busy.stop.calls.length).toBe(0); // leased -> kept regardless of age
    expect(m.list().map((e) => e.key)).toContain("busy");

    busyLease.release();
    await m.shutdown();
  });

  th.test("resident pool — a failed launch leaves no poisoned entry and can be retried", async () => {
    const { m } = mgr();
    let attempt = 0;
    const launch = async (): Promise<ResidentHandle> => {
      attempt++;
      if (attempt === 1) throw new Error("llama-server exited early");
      return { baseUrl: "http://127.0.0.1:5555", stop: () => {} };
    };

    let threw = false;
    try {
      await m.acquire({ key: "A", launch });
    } catch (err) {
      threw = true;
      expect((err as Error).message).toContain("exited early");
    }
    expect(threw).toBe(true);
    expect(m.list().length).toBe(0); // entry cleaned up, not stuck "starting"

    const lease = await m.acquire({ key: "A", launch }); // retry succeeds
    expect(lease.baseUrl).toBe("http://127.0.0.1:5555");

    await m.shutdown();
  });

  th.test("resident pool — shutdown stops every server and empties the pool", async () => {
    const { m } = mgr();
    const a = fakeModel("a");
    const b = fakeModel("b");
    const la = await m.acquire({ key: "A", launch: a.launch }); // leased
    (await m.acquire({ key: "B", launch: b.launch })).release(); // parked

    await m.shutdown();

    expect(a.stop.calls.length).toBe(1); // leased servers are stopped too on shutdown
    expect(b.stop.calls.length).toBe(1);
    expect(m.list().length).toBe(0);

    // Releasing a lease after shutdown must not throw.
    la.release();
  });
}
