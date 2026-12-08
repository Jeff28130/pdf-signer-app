"use client";

import { useEffect, useState } from "react";
import PdfViewer from "@/components/PdfViewer";

export default function Home() {
  const [showSplash, setShowSplash] = useState(true);
  const [fading, setFading] = useState(false);

  useEffect(() => {
    const fadeTimer = setTimeout(() => setFading(true), 1700);
    const hideTimer = setTimeout(() => setShowSplash(false), 2000);
    return () => {
      clearTimeout(fadeTimer);
      clearTimeout(hideTimer);
    };
  }, []);

  return (
    <>
      {showSplash && (
        <div
          className={`fixed inset-0 z-[9999] flex flex-col items-center justify-center bg-neutral-100 transition-opacity duration-300 ${
            fading ? "opacity-0 pointer-events-none" : "opacity-100"
          }`}
        >
          <img
            src="/icon-512.png"
            alt="PDF Reader"
            className="h-36 w-36 rounded-3xl shadow-xl"
          />
          <p className="mt-4 text-xl font-bold tracking-tight text-neutral-800">
            PDF Reader
          </p>
        </div>
      )}
      <PdfViewer />
    </>
  );
}
