import type { SshExecOptions, SshExecResult } from "@blossom/contracts/ssh";

/**
 * Test double for an SSH session: each exec is answered by the first rule
 * whose matcher accepts the command. Every call is recorded (with decoded
 * stdin) so tests can assert ordering such as "armed before written".
 */

export interface ScriptedCall {
  command: string;
  stdin: string | undefined;
}

export interface ScriptedRule {
  match: RegExp | ((command: string) => boolean);
  exitCode?: number;
  stdout?: string | ((command: string, stdin: string | undefined) => string);
}

export function scriptedSession(rules: ScriptedRule[]) {
  const calls: ScriptedCall[] = [];
  const encoder = new TextEncoder();
  return {
    calls,
    closed: false,
    async exec(
      command: string,
      options: SshExecOptions = {},
    ): Promise<SshExecResult> {
      const stdin =
        options.stdin === undefined
          ? undefined
          : typeof options.stdin === "string"
            ? options.stdin
            : new TextDecoder().decode(options.stdin);
      calls.push({ command, stdin });
      const rule = rules.find((candidate) =>
        typeof candidate.match === "function"
          ? candidate.match(command)
          : candidate.match.test(command),
      );
      const stdout =
        typeof rule?.stdout === "function"
          ? rule.stdout(command, stdin)
          : (rule?.stdout ?? "");
      return {
        exitCode: rule ? (rule.exitCode ?? 0) : 0,
        exitSignal: null,
        stdout: encoder.encode(stdout),
        stderr: new Uint8Array(),
      };
    },
    async close() {
      this.closed = true;
    },
  };
}

export function indexOfCall(
  calls: readonly ScriptedCall[],
  pattern: RegExp,
): number {
  return calls.findIndex((call) => pattern.test(call.command));
}
