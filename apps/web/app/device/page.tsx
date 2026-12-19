import { deviceCode } from "../../lib/device-code";
import { AccountPanel } from "../_components/account-panel";

export const metadata = { title: "Verify a device" };

export default async function DevicePage({
  searchParams,
}: PageProps<"/device">) {
  const { user_code, error } = await searchParams;
  return (
    <AccountPanel
      kind="device"
      initialCode={deviceCode(user_code)}
      failed={Boolean(error)}
    />
  );
}
