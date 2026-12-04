/** Minimal tool-result shape OpenClaw expects from execute(). */
export interface ToolResult<D = unknown> {
  content: Array<{ type: "text"; text: string }>;
  details: D;
}

/**
 * A tool failure the agent can relay plainly (SOUL rule 6: never guess numbers).
 * `ok: false` + `error` marks the call failed in OpenClaw's outcome grading.
 */
export function failure(toolName: string, message: string): ToolResult<{ ok: false; error: string }> {
  return {
    content: [
      {
        type: "text",
        text: `${toolName} failed: ${message}\nTell the user plainly that this step failed. Do not estimate or invent any numbers.`,
      },
    ],
    details: { ok: false, error: message },
  };
}
