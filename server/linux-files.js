import { spawn } from "node:child_process";

// A paste that is given up without a word (the app was closed) ends after this long. The app
// may be slow to read the next file, which a cloud drive first has to fetch.
const IDLE_MS = 600_000;
// How long the program may take for one step; an ssh connection that hangs says nothing.
const STEP_MS = 30_000;

// The files pasted into a Linux desktop. Each batch is one run of agent/linux/gome-remote-files,
// started with the target's `filesCommand` (here or over ssh), which describes the lines
// spoken with it.
export function createLinuxFiles({
  log = console.error,
  idleMs = IDLE_MS,
  stepMs = STEP_MS,
} = {}) {
  const batches = new Map();

  function start(target, batch) {
    const [command, ...args] = target.filesCommand;
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
    const run = { child, text: "", answer: undefined, timer: undefined };
    // It stays known until the app gives it up: a later frame must not start a second batch,
    // which would lack what came before.
    const over = (error) => {
      clearTimeout(run.timer);
      run.ended = error;
      run.answer?.({ error });
    };
    child.on("error", (error) => {
      log(
        `Files for "${target.id}" did not start: ${error.code ?? error.name}`,
      );
      over("unavailable");
    });
    child.on("close", () => over("unavailable"));
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text) => {
      run.text += text;
      const end = run.text.indexOf("\n");
      if (end < 0) return;
      const line = run.text.slice(0, end);
      run.text = run.text.slice(end + 1);
      try {
        run.answer?.(JSON.parse(line));
      } catch {
        run.answer?.({ error: "failed" });
      }
    });
    batches.set(batch, run);
    return run;
  }

  // Resolves to undefined, or to why it did not work: "space", "failed" or "unavailable".
  async function ask(run, head, body) {
    if (run.ended) return run.ended;
    clearTimeout(run.timer);
    run.timer = setTimeout(() => run.child.kill(), stepMs);
    const answered = new Promise((resolve) => (run.answer = resolve));
    run.child.stdin.write(`${JSON.stringify(head)}\n`);
    if (body) run.child.stdin.write(body);
    const { error } = await answered;
    run.answer = undefined;
    clearTimeout(run.timer);
    if (!run.ended) run.timer = setTimeout(() => run.child.stdin.end(), idleMs);
    return error;
  }

  return {
    put: (target, batch, frame) =>
      ask(
        batches.get(batch) ?? start(target, batch),
        { op: "put", size: frame.length },
        frame,
      ),
    async paste(target, batch) {
      const run = batches.get(batch);
      if (!run) return "failed";
      const error = await ask(run, { op: "paste" });
      // From here on it lives as long as the desktop's clipboard is its own.
      if (!error) {
        clearTimeout(run.timer);
        batches.delete(batch);
      }
      return error;
    },
    // Its input ends before "paste": the program removes what it has.
    async remove(target, batch) {
      const run = batches.get(batch);
      batches.delete(batch);
      if (!run || run.ended) return;
      run.child.stdin.end();
      clearTimeout(run.timer);
      run.timer = setTimeout(() => run.child.kill(), stepMs);
    },
    close() {
      for (const { child, timer } of batches.values()) {
        clearTimeout(timer);
        child.stdin.end();
      }
    },
  };
}
