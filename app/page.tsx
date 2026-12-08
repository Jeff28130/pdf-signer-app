"use client";

import { useEffect, useState } from "react";
import PdfViewer from "@/components/PdfViewer";

export default function Home() {
  const [showSplash, setShowSplash] = useState(true);
  const [fading, setFading] = useState(false);

  useEffect(() => {
    const fadeTimer = setTimeout(() => setFading(true), 3600);
    const hideTimer = setTimeout(() => setShowSplash(false), 4000);
    return () => {
      clearTimeout(fadeTimer);
      clearTimeout(hideTimer);
    };
  }, []);

  return (
    <>
      {showSplash && (
        <div
          className={`fixed inset-0 z-[9999] flex flex-col items-center justify-center bg-neutral-100 transition-opacity duration-400 ${
            fading ? "opacity-0 pointer-events-none" : "opacity-100"
          }`}
        >
          <img
            src="/icon-512.png"
            alt="PDF Reader"
            className="h-72 w-72 max-w-[75vw] rounded-[2.5rem] shadow-2xl"
          />
          <p className="mt-6 text-2xl font-bold tracking-tight text-neutral-800">
            PDF Reader
          </p>
        </div>
      )}
      <PdfViewer />
    </>
  );
}
