import { AccountPanel } from "../_components/account-panel";

export const metadata = { title: "Sign in" };

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  const { error } = await searchParams;
  return <AccountPanel kind="login" failed={Boolean(error)} />;
}
