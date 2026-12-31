import * as readline from 'node:readline';

export interface CliIo {
  write(text: string): void;
  writeError(text: string): void;
  prompt(question: string): Promise<string>;
  dispose?(): void;
}

/**
 * Interactive terminal IO. Prompts are written to stdout; logs and errors go
 * to stderr. If stdin closes before a prompt is answered (for example in a
 * non-interactive pipeline), the pending prompt resolves to an empty string
 * instead of hanging forever.
 */
export function createNodeCliIo(): CliIo {
  let rl: readline.Interface | undefined;
  let pendingPrompt: ((answer: string) => void) | undefined;

  const ensureInterface = (): readline.Interface => {
    if (!rl) {
      const iface = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: Boolean(process.stdin.isTTY),
      });
      iface.on('close', () => {
        if (pendingPrompt) {
          const resolve = pendingPrompt;
          pendingPrompt = undefined;
          resolve('');
        }
        rl = undefined;
      });
      rl = iface;
    }
    return rl;
  };

  return {
    write: (text) => {
      process.stdout.write(text);
    },
    writeError: (text) => {
      process.stderr.write(text);
    },
    prompt: (question) =>
      new Promise<string>((resolve) => {
        const iface = ensureInterface();
        pendingPrompt = (answer) => resolve(answer);
        try {
          iface.question(question, (answer) => {
            pendingPrompt = undefined;
            resolve(answer);
          });
        } catch {
          pendingPrompt = undefined;
          resolve('');
        }
      }),
    dispose: () => {
      if (pendingPrompt) {
        const resolve = pendingPrompt;
        pendingPrompt = undefined;
        resolve('');
      }
      rl?.close();
      rl = undefined;
    },
  };
}
