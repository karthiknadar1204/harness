"use client";

import { CommandBlock } from "@repo/ui/command-block";
import { useState } from "react";
import styles from "./install.module.css";

const setup = {
  macOS: {
    machines: "Apple silicon and Intel",
    account: "Unlock macOS Keychain for account login.",
    command:
      'mkdir -p "$HOME/.local/bin" &&\ninstall -m 755 apps/cli/dist/harness "$HOME/.local/bin/harness"',
  },
  Linux: {
    machines: "ARM64 and x86-64",
    account:
      "For account login, use a desktop session with an unlocked Secret Service keyring.",
    command: 'install -Dm755 apps/cli/dist/harness "$HOME/.local/bin/harness"',
  },
};

export function Platform() {
  const [os, setOs] = useState<keyof typeof setup>("macOS");
  const selected = setup[os];
  const command = `git clone --depth 1 https://github.com/karthiknadar1204/harness.git &&
cd harness &&
bun install --frozen-lockfile &&
bun run build &&
${selected.command} &&
export PATH="$HOME/.local/bin:$PATH" &&
harness --version &&
harness doctor`;

  return (
    <>
      <fieldset className={styles.platform}>
        <legend>Operating system</legend>
        {(["macOS", "Linux"] as const).map((name) => (
          <label key={name}>
            <input
              type="radio"
              name="os"
              value={name}
              checked={os === name}
              onChange={() => setOs(name)}
            />
            {name}
          </label>
        ))}
      </fieldset>
      <p>
        {selected.machines}. {selected.account}
      </p>
      <CommandBlock
        key={os}
        label={`${os} install commands`}
        command={command}
        className={styles.shell}
      />
    </>
  );
}
