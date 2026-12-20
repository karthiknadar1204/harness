import type { Metadata } from "next";
import localFont from "next/font/local";
import Image from "next/image";
import Link from "next/link";
import "./globals.css";

const geistSans = localFont({
  src: "./fonts/GeistVF.woff",
  variable: "--font-geist-sans",
});
const geistMono = localFont({
  src: "./fonts/GeistMonoVF.woff",
  variable: "--font-geist-mono",
});

export const metadata: Metadata = {
  title: { default: "Harness CLI", template: "%s · Harness" },
  description:
    "Explore code, plan changes and approve edits in your terminal. Install Harness for macOS or Linux, choose a model and manage your account.",
  referrer: "strict-origin",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className={`${geistSans.variable} ${geistMono.variable}`}>
        <a className="skip" href="#main">
          Skip to content
        </a>
        <header>
          <Link href="/" className="brand">
            <Image src="/icon.svg" width={32} height={32} alt="" />
            Harness
          </Link>
          <nav aria-label="Main">
            <Link href="/install">Install</Link>
            <Link href="/#models">Models</Link>
            <Link href="/#privacy">Privacy</Link>
          </nav>
          <a
            href="https://github.com/karthiknadar1204/harness"
            className="source"
          >
            GitHub <span aria-hidden="true">↗</span>
          </a>
        </header>
        <main id="main" tabIndex={-1}>
          {children}
        </main>
      </body>
    </html>
  );
}
