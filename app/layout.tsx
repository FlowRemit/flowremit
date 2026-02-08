import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "FlowRemit - Autonomous International Payroll",
  description:
    "3-second payments, zero fees, 100% on-chain automation using Flow native scheduled transactions",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className="bg-gray-950 text-gray-100 min-h-screen antialiased">
        {children}
      </body>
    </html>
  );
}
