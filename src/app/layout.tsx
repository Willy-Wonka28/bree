import type { Metadata, Viewport } from "next";
import { Geist, Space_Grotesk } from "next/font/google";
import { Providers } from "@/components/Providers";
import { ShaderBackground } from "@/components/ShaderBackground";
import "./globals.css";

const geist = Geist({ variable: "--font-geist", subsets: ["latin"], weight: ["400", "500", "600", "700"], display: "swap" });
const grotesk = Space_Grotesk({ variable: "--font-grotesk", subsets: ["latin"], weight: ["500", "600", "700"], display: "swap" });

const title = "Bree | The best yield on Sui, in one tap";
const description = "Pick how much risk you want. Bree finds the best yield across Sui, shows you every move, and you sign once.";

export const metadata: Metadata = {
  metadataBase: new URL("https://usebree.vercel.app"),
  title,
  description,
  openGraph: {
    title,
    description,
    url: "/",
    siteName: "Bree",
    type: "website",
    images: [
      {
        url: "/banner.png",
        width: 1915,
        height: 823,
        alt: "Bree — the best yield on Sui, in one tap",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title,
    description,
    images: ["/banner.png"],
  },
  icons: {
    icon: [
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
      { url: "/favicon-16x16.png", sizes: "16x16", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
};

export const viewport: Viewport = {
  themeColor: "#E7EFFF",
  colorScheme: "light",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${geist.variable} ${grotesk.variable}`}>
      <body>
        <ShaderBackground />
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
