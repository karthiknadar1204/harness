import { AccountPanel } from "../../_components/account-panel";
import { Devices } from "./devices";

export const metadata = { title: "Devices" };

export default async function DevicesPage({
  searchParams,
}: PageProps<"/account/devices">) {
  const { error } = await searchParams;
  return (
    <AccountPanel kind="account" section="devices" failed={Boolean(error)}>
      <Devices />
    </AccountPanel>
  );
}
