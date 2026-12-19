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
  description: "Sign in to Harness and connect your terminal to your account.",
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
        <header>
          <Link href="/" className="brand">
            <Image src="/icon.svg" width={32} height={32} alt="" />
            Harness
          </Link>
          <a
            href="https://github.com/karthiknadar1204/harness"
            className="source"
          >
            View on GitHub <span aria-hidden="true">↗</span>
          </a>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
