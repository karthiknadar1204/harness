import { historyIdSchema } from "@repo/contracts/history";
import { notFound } from "next/navigation";
import { AccountPanel } from "../../../_components/account-panel";
import { Transcript } from "../transcript";

export const metadata = { title: "Shared conversation" };

export default async function TranscriptPage({
  params,
  searchParams,
}: PageProps<"/account/history/[id]">) {
  const [{ id }, { error }] = await Promise.all([params, searchParams]);
  const valid = historyIdSchema.safeParse(id);
  if (!valid.success) notFound();
  return (
    <AccountPanel
      kind="account"
      section="history"
      historyId={valid.data}
      failed={Boolean(error)}
    >
      <Transcript key={valid.data} exportId={valid.data} />
    </AccountPanel>
  );
}
