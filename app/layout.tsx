import "./globals.css";
import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  title: "PDF Reader",
  manifest: '/manifest.json',
};

export const viewport: Viewport = {
  viewportFit: 'cover',
  themeColor: '#ffffff', // match theme_color in your manifest
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}