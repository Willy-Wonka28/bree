import type { Metadata, Viewport } from "next";
import { Radio_Canada_Big, Red_Hat_Display, Spline_Sans_Mono } from "next/font/google";
import { AuroraBackground } from "@/components/AuroraBackground";
import { PwaSplash } from "@/components/PwaSplash";
import { Providers } from "@/components/providers/Providers";
import "./globals.css";

const redHat = Red_Hat_Display({
  variable: "--font-red-hat",
  subsets: ["latin"],
  weight: ["600", "800"],
  display: "swap",
});

const radioCanada = Radio_Canada_Big({
  variable: "--font-radio-canada",
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  display: "swap",
});

const splineMono = Spline_Sans_Mono({
  variable: "--font-spline-mono",
  subsets: ["latin"],
  weight: ["500"],
  display: "swap",
});

export const metadata: Metadata = {
  title: "Bree | Your personal DeFi buddy",
  description:
    "Bree turns idle naira into yield-earning dollars on Sui, and cashes out to any Nigerian bank when you ask.",
  icons: {
    icon: [
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
      { url: "/favicon-16x16.png", sizes: "16x16", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
};

export const viewport: Viewport = {
  themeColor: "#04051A",
  colorScheme: "dark",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${redHat.variable} ${radioCanada.variable} ${splineMono.variable} h-full antialiased`}
    >
      <body className="h-dvh overflow-hidden bg-abyss-void font-body text-on-surface-glass">
        <AuroraBackground />
        <div id="app-shell">
          <Providers>{children}</Providers>
        </div>
        <PwaSplash />
      </body>
    </html>
  );
}
