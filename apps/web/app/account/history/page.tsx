import { AccountPanel } from "../../_components/account-panel";
import { History } from "./history";

export const metadata = { title: "Conversation history" };

export default async function HistoryPage({
  searchParams,
}: PageProps<"/account/history">) {
  const { error } = await searchParams;
  return (
    <AccountPanel kind="account" section="history" failed={Boolean(error)}>
      <History />
    </AccountPanel>
  );
}
