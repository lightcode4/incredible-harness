import {
  FilesystemPolicyError,
  resolveToolPath,
  type ResolvedToolPath,
} from "../filesystem-policy.ts";
import type { ToolContext, ToolOutput } from "../types.ts";

/** Resolve a tool argument through the active chat filesystem policy. */
export async function resolveContextPath(
  ctx: ToolContext,
  targetPath: string,
  mode?: "read" | "write" | "delete",
): Promise<ResolvedToolPath> {
  return resolveToolPath({
    workspaceDir: ctx.workspaceDir,
    targetPath,
    allowedDirs: ctx.allowedDirs,
    mode: mode ?? ctx.accessMode ?? "read",
    sensitiveFiles: ctx.sensitiveFiles,
  });
}

/** Convert a policy rejection into the standard tool error contract. */
export function filesystemPolicyOutput(error: unknown): ToolOutput | null {
  if (!(error instanceof FilesystemPolicyError)) return null;
  return {
    content: error.message,
    isError: true,
    metadata: {
      code: error.code,
      path: error.path,
      retryable: false,
      hint:
        error.code === "FS_SENSITIVE_GRANT_REQUIRED"
          ? "Request an explicit per-chat file-sensitive grant for this path."
          : error.code === "FS_SHELL_SENSITIVE_DENIED"
            ? "Request an explicit per-chat shell-sensitive grant and human approval."
            : "The path is outside the current workspace or active connected-folder grants.",
    },
  };
}
