import type { Metadata } from "next";
import { Inter } from "next/font/google";
import "./globals.css";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

export const metadata: Metadata = {
  title: "multitype",
  description:
    "Challenge players worldwide in real-time 1v1 and Team Deathmatch typing duels. Measure your WPM, climb the leaderboards, and become the best on multitype.",
  icons: {
    icon: "/wallpapers/keyboard.png",
    shortcut: "/wallpapers/keyboard.png",
    apple: "/wallpapers/keyboard.png",
  },
  keywords: ["typing game", "WPM", "typing speed", "multiplayer", "competitive typing"],
  openGraph: {
    title: "multitype – Competitive Real-Time Typing Battles",
    description: "Real-time 1v1 and Team Deathmatch typing duels. Zero-delay WebSocket syncing.",
    type: "website",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${inter.variable} dark`}>
      <body className="antialiased">{children}</body>
    </html>
  );
}
