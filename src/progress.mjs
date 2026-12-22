// Tiny terminal step spinner: animated while a step runs, green check
// when it lands, red cross on failure. Plain lines when not a TTY or
// NO_COLOR is set, so logs and pipes stay clean.
const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const color = process.stdout.isTTY && !process.env.NO_COLOR;
const green = (s) => (color ? `\x1b[32m${s}\x1b[0m` : s);
const red = (s) => (color ? `\x1b[31m${s}\x1b[0m` : s);
const dim = (s) => (color ? `\x1b[2m${s}\x1b[0m` : s);

export async function step(label, fn, { quiet = false, ttyOnly = false } = {}) {
  if (quiet || (ttyOnly && !process.stdout.isTTY)) return fn();
  if (!process.stdout.isTTY) {
    const result = await fn();
    process.stdout.write(`${green("✓")} ${label}\n`);
    return result;
  }
  let frame = 0;
  const render = () => {
    process.stdout.write(`\r\x1b[2K${dim(FRAMES[frame++ % FRAMES.length])} ${label}…`);
  };
  render();
  const timer = setInterval(render, 80);
  timer.unref?.();
  try {
    const result = await fn();
    clearInterval(timer);
    process.stdout.write(`\r\x1b[2K${green("✓")} ${label}\n`);
    return result;
  } catch (e) {
    clearInterval(timer);
    process.stdout.write(`\r\x1b[2K${red("✗")} ${label}\n`);
    throw e;
  }
}

export { green };
export const done = (msg) => process.stdout.write(`${green("✓")} ${msg}\n`);
