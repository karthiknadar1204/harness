export type StopCode = 129 | 130 | 141 | 143;

export function processSignals(stop: (code: StopCode) => void) {
  const interrupt = () => stop(130);
  const terminate = () => stop(143);
  const hangup = () => stop(129);
  const pipe = () => stop(141);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  process.on("SIGHUP", hangup);
  process.on("SIGPIPE", pipe);
  return {
    [Symbol.dispose]() {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
      process.off("SIGHUP", hangup);
      process.off("SIGPIPE", pipe);
    },
  };
}

export function terminalSignals(stop: (code: StopCode) => void) {
  const signals = processSignals(stop);
  const hangup = () => stop(129);
  const pipe = () => stop(141);
  process.stdin.on("end", hangup);
  process.stdin.on("error", hangup);
  process.stdout.on("error", pipe);
  return {
    [Symbol.dispose]() {
      signals[Symbol.dispose]();
      process.stdin.off("end", hangup);
      process.stdin.off("error", hangup);
      process.stdout.off("error", pipe);
    },
  };
}
