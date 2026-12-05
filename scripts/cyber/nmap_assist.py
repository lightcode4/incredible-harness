#!/usr/bin/env python3
"""
Nmap Assistant — Wrapper around nmap for host discovery, port scanning,
service/OS detection, NSE script execution, and results parsing.

Called by the TypeScript bridge via `python3 scripts/cyber/nmap_assist.py`.
Accepts JSON on stdin, returns JSON on stdout.

Requires: nmap installed (`nmap` in PATH)
"""
import json
import sys
import os
import re
import subprocess
import xml.etree.ElementTree as ET
from datetime import datetime
from typing import Any

# ── Constants ──────────────────────────────────────────────────────

DEFAULT_PORTS = "22,80,443,8080,8443"
COMMON_PORTS = "21,22,23,25,53,80,110,111,135,139,143,443,445,465,587,993,995,1433,1521,2049,3306,3389,5432,5900,6379,6443,8080,8443,9000,9090,27017"
TOP_PORTS = "20,21,22,23,25,53,80,110,111,135,139,143,389,443,445,465,500,512,513,514,520,523,524,541,548,554,563,587,593,623,626,631,636,639,646,648,666,667,668,669,670,671,672,673,674,675,676,677,678,679,680,681,682,683,684,685,686,687,688,689,690,691,692,693,694,695,696,697,698,699,700,701,702,703,704,705,706,707,708,709,710,711,712,713,714,715,716,717,718,719,720,721,722,723,724,725,726,727,728,729,730,731,732,733,734,735,736,737,738,739,740,741,742,743,744,745,746,747,748,749,750,751,752,753,754,755,756,757,758,759,760,761,762,763,764,765,766,767,768,769,770,771,772,773,774,775,776,777,778,779,780,781,782,783,784,785,786,787,788,789,790,791,792,793,794,795,796,797,798,799,800,801,802,803,804,805,806,807,808,809,810,811,812,813,814,815,816,817,818,819,820,821,822,823,824,825,826,827,828,829,830,831,832,833,834,835,836,837,838,839,840,841,842,843,844,845,846,847,848,849,850,851,852,853,854,855,856,857,858,859,860,861,862,863,864,865,866,867,868,869,870,871,872,873,874,875,876,877,878,879,880,881,882,883,884,885,886,887,888,889,890,891,892,893,894,895,896,897,898,899,900,901,902,903,904,905,906,907,908,909,910,911,912,913,914,915,916,917,918,919,920,921,922,923,924,925,926,927,928,929,930,931,932,933,934,935,936,937,938,939,940,941,942,943,944,945,946,947,948,949,950,951,952,953,954,955,956,957,958,959,960,961,962,963,964,965,966,967,968,969,970,971,972,973,974,975,976,977,978,979,980,981,982,983,984,985,986,987,988,989,990,991,992,993,994,995,996,997,998,999,1000,1001,1002,1003,1004,1005,1006,1007,1008,1009,1010,1011,1012,1013,1014,1015,1016,1017,1018,1019,1020,1021,1022,1023,1024,1025,1026,1027,1028,1029,1030,1031,1032,1033,1034,1035,1036,1037,1038,1039,1040,1041,1042,1043,1044,1045,1046,1047,1048,1049,1050,1051,1052,1053,1054,1055,1056,1057,1058,1059,1060,1061,1062,1063,1064,1065,1066,1067,1068,1069,1070,1071,1072,1073,1074,1075,1076,1077,1078,1079,1080,1081,1082,1083,1084,1085,1086,1087,1088,1089,1090,1091,1092,1093,1094,1095,1096,1097,1098,1099,1100,1101,1102,1103,1104,1105,1106,1107,1108,1109,1110,1111,1112,1113,1114,1115,1116,1117,1118,1119,1120,1121,1122,1123,1124,1125,1126,1127,1128,1129,1130,1131,1132,1133,1134,1135,1136,1137,1138,1139,1140,1141,1142,1143,1144,1145,1146,1147,1148,1149,1150,1151,1152,1153,1154,1155,1156,1157,1158,1159,1160,1161,1162,1163,1164,1165,1166,1167,1168,1169,1170,1171,1172,1173,1174,1175,1176,1177,1178,1179,1180,1181,1182,1183,1184,1185,1186,1187,1188,1189,1190,1191,1192,1193,1194,1195,1196,1197,1198,1199,1200,1201,1202,1203,1204,1205,1206,1207,1208,1209,1210,1211,1212,1213,1214,1215,1216,1217,1218,1219,1220,1221,1222,1223,1224,1225,1226,1227,1228,1229,1230,1231,1232,1233,1234,1235,1236,1237,1238,1239,1240,1241,1242,1243,1244,1245,1246,1247,1248,1249,1250,1251,1252,1253,1254,1255,1256,1257,1258,1259,1260,1261,1262,1263,1264,1265,1266,1267,1268,1269,1270,1271,1272,1273,1274,1275,1276,1277,1278,1279,1280,1281,1282,1283,1284,1285,1286,1287,1288,1289,1290,1291,1292,1293,1294,1295,1296,1297,1298,1299,1300,1301,1302,1303,1304,1305,1306,1307,1308,1309,1310,1311,1312,1313,1314,1315,1316,1317,1318,1319,1320,1321,1322,1323,1324,1325,1326,1327,1328,1329,1330,1331,1332,1333,1334,1335,1336,1337,1338,1339,1340,1341,1342,1343,1344,1345,1346,1347,1348,1349,1350,1351,1352,1353,1354,1355,1356,1357,1358,1359,1360,1361,1362,1363,1364,1365,1366,1367,1368,1369,1370,1371,1372,1373,1374,1375,1376,1377,1378,1379,1380,1381,1382,1383,1384,1385,1386,1387,1388,1389,1390,1391,1392,1393,1394,1395,1396,1397,1398,1399,1400,1401,1402,1403,1404,1405,1406,1407,1408,1409,1410,1411,1412,1413,1414,1415,1416,1417,1418,1419,1420,1421,1422,1423,1424,1425,1426,1427,1428,1429,1430,1431,1432,1433,1434,1435,1436,1437,1438,1439,1440,1441,1442,1443,1444,1445,1446,1447,1448,1449,1450,1451,1452,1453,1454,1455,1456,1457,1458,1459,1460,1461,1462,1463,1464,1465,1466,1467,1468,1469,1470,1471,1472,1473,1474,1475,1476,1477,1478,1479,1480,1481,1482,1483,1484,1485,1486,1487,1488,1489,1490,1491,1492,1493,1494,1495,1496,1497,1498,1499,1500,1501,1502,1503,1504,1505,1506,1507,1508,1509,1510,1511,1512,1513,1514,1515,1516,1517,1518,1519,1520,1521,1522,1523,1524,1525,1526,1527,1528,1529,1530,1531,1532,1533,1534,1535,1536,1537,1538,1539,1540,1541,1542,1543,1544,1545,1546,1547,1548,1549,1550,1551,1552,1553,1554,1555,1556,1557,1558,1559,1560,1561,1562,1563,1564,1565,1566,1567,1568,1569,1570,1571,1572,1573,1574,1575,1576,1577,1578,1579,1580,1581,1582,1583,1584,1585,1586,1587,1588,1589,1590,1591,1592,1593,1594,1595,1596,1597,1598,1599,1600,1601,1602,1603,1604,1605,1606,1607,1608,1609,1610,1611,1612,1613,1614,1615,1616,1617,1618,1619,1620,1621,1622,1623,1624,1625,1626,1627,1628,1629,1630,1631,1632,1633,1634,1635,1636,1637,1638,1639,1640,1641,1642,1643,1644,1645,1646,1647,1648,1649,1650,1651,1652,1653,1654,1655,1656,1657,1658,1659,1660,1661,1662,1663,1664,1665,1666,1667,1668,1669,1670,1671,1672,1673,1674,1675,1676,1677,1678,1679,1680,1681,1682,1683,1684,1685,1686,1687,1688,1689,1690,1691,1692,1693,1694,1695,1696,1697,1698,1699,1700,1701,1702,1703,1704,1705,1706,1707,1708,1709,1710,1711,1712,1713,1714,1715,1716,1717,1718,1719,1720,1721,1722,1723,1724,1725,1726,1727,1728,1729,1730,1731,1732,1733,1734,1735,1736,1737,1738,1739,1740,1741,1742,1743,1744,1745,1746,1747,1748,1749,1750,1751,1752,1753,1754,1755,1756,1757,1758,1759,1760,1761,1762,1763,1764,1765,1766,1767,1768,1769,1770,1771,1772,1773,1774,1775,1776,1777,1778,1779,1780,1781,1782,1783,1784,1785,1786,1787,1788,1789,1790,1791,1792,1793,1794,1795,1796,1797,1798,1799,1800,1801,1802,1803,1804,1805,1806,1807,1808,1809,1810,1811,1812,1813,1814,1815,1816,1817,1818,1819,1820,1821,1822,1823,1824,1825,1826,1827,1828,1829,1830,1831,1832,1833,1834,1835,1836,1837,1838,1839,1840,1841,1842,1843,1844,1845,1846,1847,1848,1849,1850,1851,1852,1853,1854,1855,1856,1857,1858,1859,1860,1861,1862,1863,1864,1865,1866,1867,1868,1869,1870,1871,1872,1873,1874,1875,1876,1877,1878,1879,1880,1881,1882,1883,1884,1885,1886,1887,1888,1889,1890,1891,1892,1893,1894,1895,1896,1897,1898,1899,1900,1901,1902,1903,1904,1905,1906,1907,1908,1909,1910,1911,1912,1913,1914,1915,1916,1917,1918,1919,1920,1921,1922,1923,1924,1925,1926,1927,1928,1929,1930,1931,1932,1933,1934,1935,1936,1937,1938,1939,1940,1941,1942,1943,1944,1945,1946,1947,1948,1949,1950,1951,1952,1953,1954,1955,1956,1957,1958,1959,1960,1961,1962,1963,1964,1965,1966,1967,1968,1969,1970,1971,1972,1973,1974,1975,1976,1977,1978,1979,1980,1981,1982,1983,1984,1985,1986,1987,1988,1989,1990,1991,1992,1993,1994,1995,1996,1997,1998,1999,2000"

TIMING_TEMPLATES = {
    "paranoid": "0",
    "sneaky": "1",
    "polite": "2",
    "normal": "3",
    "aggressive": "4",
    "insane": "5",
}

OUTPUT_FORMATS = ["xml", "normal", "grepable", "all"]

SCAN_CATEGORIES = ["ping", "port", "service", "os", "nse", "traceroute", "all"]


# ── Helpers ────────────────────────────────────────────────────────

def now_iso() -> str:
    return datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")


def find_nmap() -> str | None:
    """Locate nmap binary."""
    for p in os.environ.get("PATH", "").split(":"):
        candidate = os.path.join(p, "nmap")
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    for p in ["/usr/bin/nmap", "/usr/local/bin/nmap", "/opt/homebrew/bin/nmap"]:
        if os.path.isfile(p) and os.access(p, os.X_OK):
            return p
    return None


def build_nmap_command(target: str, scan_type: str = "port", ports: str = "", extra_args: str = "") -> list[str]:
    """Build nmap command arguments."""
    cmd = [find_nmap(), "-v", "-oX", "-"]  # XML output to stdout

    if scan_type == "ping":
        cmd.extend(["-sn"])
    elif scan_type == "port":
        cmd.extend(["-sS", "-T4"])
        if ports:
            cmd.extend(["-p", ports])
        else:
            cmd.extend(["--top-ports", "1000"])
    elif scan_type == "service":
        cmd.extend(["-sV", "-T4"])
        if ports:
            cmd.extend(["-p", ports])
    elif scan_type == "os":
        cmd.extend(["-O", "-T4"])
    elif scan_type == "nse":
        cmd.extend(["-sC", "-T4"])
    elif scan_type == "traceroute":
        cmd.extend(["--traceroute", "-T4"])
    elif scan_type == "all" or scan_type == "full":
        cmd.extend(["-sS", "-sV", "-O", "-sC", "--traceroute", "-T4"])
        if ports:
            cmd.extend(["-p", ports])
        else:
            cmd.extend(["--top-ports", "1000"])
    else:
        cmd.extend(["-sS", "-T4"])

    if extra_args:
        cmd.extend(extra_args.split())

    cmd.append(target)
    return cmd


def parse_nmap_xml(xml_text: str) -> dict:
    """Parse nmap XML output into a structured dict."""
    result = {
        "scan_info": {},
        "hosts": [],
        "total_hosts": 0,
        "total_open_ports": 0,
    }

    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as e:
        result["error"] = f"XML parse error: {e}"
        return result

    # Scan info
    scan_info = root.find("scaninfo")
    result["scan_info"] = {
        "type": scan_info.get("type", "") if scan_info is not None else "",
        "protocol": scan_info.get("protocol", "") if scan_info is not None else "",
        "num_services": int(scan_info.get("numservices", 0)) if scan_info is not None else 0,
    }

    # Verbose
    verbose = root.find("verbose")
    result["verbose_level"] = int(verbose.get("level", 0)) if verbose is not None else 0

    # Hosts
    for host_elem in root.findall("host"):
        host = {}

        # Status
        status = host_elem.find("status")
        if status is not None:
            host["state"] = status.get("state", "unknown")
            host["reason"] = status.get("reason", "")

        # Address
        addr = host_elem.find("address")
        if addr is not None:
            host["ip"] = addr.get("addr", "")
            host["addr_type"] = addr.get("addrtype", "")

        # Hostnames
        hostnames = host_elem.find("hostnames")
        host["hostnames"] = []
        if hostnames is not None:
            for hn in hostnames.findall("hostname"):
                host["hostnames"].append({
                    "name": hn.get("name", ""),
                    "type": hn.get("type", ""),
                })

        # Ports
        ports = host_elem.find("ports")
        host["ports"] = []
        if ports is not None:
            for port_elem in ports.findall("port"):
                port = {
                    "port": int(port_elem.get("portid", 0)),
                    "protocol": port_elem.get("protocol", ""),
                    "state": "unknown",
                    "service": {},
                }

                state = port_elem.find("state")
                if state is not None:
                    port["state"] = state.get("state", "unknown")

                service = port_elem.find("service")
                if service is not None:
                    port["service"] = {
                        "name": service.get("name", ""),
                        "product": service.get("product", ""),
                        "version": service.get("version", ""),
                        "extrainfo": service.get("extrainfo", ""),
                        "ostype": service.get("ostype", ""),
                        "method": service.get("method", ""),
                        "conf": int(service.get("conf", 0)),
                    }

                host["ports"].append(port)

        # OS
        os_elem = host_elem.find("os")
        host["os"] = {}
        if os_elem is not None:
            osmatch = os_elem.find("osmatch")
            if osmatch is not None:
                host["os"] = {
                    "name": osmatch.get("name", ""),
                    "accuracy": int(osmatch.get("accuracy", 0)),
                    "family": osmatch.get("osfamily", ""),
                    "vendor": osmatch.get("vendor", ""),
                    "type": osmatch.get("osgen", ""),
                }

        # Traceroute
        trace = host_elem.find("trace")
        host["traceroute"] = []
        if trace is not None:
            for hop in trace.findall("hop"):
                host["traceroute"].append({
                    "ttl": int(hop.get("ttl", 0)),
                    "ip": hop.get("ipaddr", ""),
                    "hostname": hop.get("host", ""),
                    "rtt": float(hop.get("rtt", 0)),
                })

        # Host scripts (NSE)
        host_scripts = host_elem.find("hostscript")
        host["scripts"] = []
        if host_scripts is not None:
            for script in host_scripts.findall("script"):
                host["scripts"].append({
                    "id": script.get("id", ""),
                    "output": script.get("output", ""),
                    "elements": list(script),
                })

        result["hosts"].append(host)

    result["total_hosts"] = len(result["hosts"])
    result["total_open_ports"] = sum(len(h["ports"]) for h in result["hosts"])
    return result


# ── Scan Functions ─────────────────────────────────────────────────

def run_scan(
    target: str,
    scan_type: str = "port",
    ports: str = "",
    extra_args: str = "",
    timing: str = "normal",
) -> dict:
    """Execute nmap scan and return parsed results."""
    nmap = find_nmap()
    if not nmap:
        return {"ok": False, "error": "nmap not found on system"}

    cmd = build_nmap_command(target, scan_type, ports, extra_args)

    import time
    start = time.time()

    try:
        result = subprocess.run(
            cmd, capture_output=True, text=True, timeout=600,
        )
        elapsed = int((time.time() - start) * 1000)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "nmap scan timed out after 600s"}
    except FileNotFoundError:
        return {"ok": False, "error": "nmap not found"}
    except Exception as e:
        return {"ok": False, "error": f"nmap execution error: {e}"}

    if result.returncode != 0:
        return {
            "ok": False,
            "error": f"nmap exited {result.returncode}",
            "stderr": result.stderr[:1000],
        }

    parsed = parse_nmap_xml(result.stdout)
    parsed["duration_ms"] = elapsed
    parsed["scan_type"] = scan_type
    parsed["target"] = target
    parsed["raw_stdout_len"] = len(result.stdout)
    parsed["scanned_at"] = now_iso()

    # Also include stderr for any warnings
    if result.stderr.strip():
        parsed["nmap_warnings"] = result.stderr.strip()[:1000]

    return {"ok": True, "data": parsed}


def quick_scan(target: str) -> dict:
    """Quick scan: common ports + service detection."""
    return run_scan(target, "service", COMMON_PORTS)


def full_scan(target: str) -> dict:
    """Full scan: all categories with top 1000 ports."""
    return run_scan(target, "full", TOP_PORTS, "-Pn")


def ping_sweep(target: str) -> dict:
    """Ping sweep discovery scan."""
    return run_scan(target, "ping", "", "")


def nse_scan(target: str, script: str = "default") -> dict:
    """Run NSE scripts against target."""
    if script and script != "default" and script != "safe":
        extra = f"--script={script}"
    elif script == "safe":
        extra = "--script=safe"
    else:
        extra = "-sC"
    return run_scan(target, "nse", "", extra)


def check_nmap_version() -> dict:
    """Check nmap version and availability."""
    nmap = find_nmap()
    if not nmap:
        return {"available": False, "version": "", "error": "nmap not found"}

    try:
        result = subprocess.run(
            [nmap, "--version"], capture_output=True, text=True, timeout=10
        )
        return {
            "available": True,
            "path": nmap,
            "version": result.stdout.strip()[:200] if result.returncode == 0 else "unknown",
        }
    except Exception as e:
        return {"available": True, "path": nmap, "version": "unknown", "error": str(e)}


# ── Action Router ──────────────────────────────────────────────────

def handle_action(action: str, data: dict) -> dict:
    if action == "check":
        return {"ok": True, "data": check_nmap_version()}

    elif action == "scan":
        target = data.get("target", "")
        if not target:
            return {"ok": False, "error": "Missing 'target'"}
        scan_type = data.get("scan_type", "port")
        ports = data.get("ports", "")
        extra_args = data.get("extra_args", "")
        timing = data.get("timing", "normal")
        return run_scan(target, scan_type, ports, extra_args, timing)

    elif action == "quick_scan":
        target = data.get("target", "")
        if not target:
            return {"ok": False, "error": "Missing 'target'"}
        return quick_scan(target)

    elif action == "full_scan":
        target = data.get("target", "")
        if not target:
            return {"ok": False, "error": "Missing 'target'"}
        return full_scan(target)

    elif action == "ping_sweep":
        target = data.get("target", "")
        if not target:
            return {"ok": False, "error": "Missing 'target'"}
        return ping_sweep(target)

    elif action == "nse":
        target = data.get("target", "")
        script = data.get("script", "default")
        if not target:
            return {"ok": False, "error": "Missing 'target'"}
        return nse_scan(target, script)

    elif action == "parse_xml":
        xml_text = data.get("xml", "")
        if not xml_text:
            return {"ok": False, "error": "Missing 'xml'"}
        return {"ok": True, "data": parse_nmap_xml(xml_text)}

    else:
        return {"ok": False, "error": f"Unknown action: {action}"}


if __name__ == "__main__":
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError as e:
        print(json.dumps({"ok": False, "error": f"Invalid JSON input: {e}"}))
        sys.exit(1)

    action = payload.get("action", "")
    if not action:
        print(json.dumps({"ok": False, "error": "Missing 'action' field"}))
        sys.exit(1)

    result = handle_action(action, payload)
    print(json.dumps(result))