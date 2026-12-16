import type { Metadata, Viewport } from 'next';
import './globals.css';
import './chat-theme.css';
import { RegisterSW } from '@/components/RegisterSW';

// Everything a bystander (or the OS app switcher / home screen) can see must look like a plain calculator.
export const metadata: Metadata = {
  title: 'E-Browser',
  description: 'A fast and simple web browser',
  manifest: '/manifest.json',
  icons: {
    icon: '/favicon.png',
    apple: '/apple-touch-icon.png',
  },
  appleWebApp: {
    capable: true,
    title: 'E-Browser',
    statusBarStyle: 'default',
  },
  formatDetection: { telephone: false },
  // Chrome deprecated apple-mobile-web-app-capable (added above by appleWebApp) in favour of this one.
  other: { 'mobile-web-app-capable': 'yes' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: 'cover',
  interactiveWidget: 'resizes-content',
  themeColor: '#ffffff',
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    // suppressHydrationWarning: browser extensions (ColorZilla's cz-shortcut-listen, dark-mode and translate tools, ...)
    // add attributes to <html>/<body> before React starts; that is not an app bug and only fills the console.
    <html lang="en" className="dark" suppressHydrationWarning>
      <body suppressHydrationWarning className="bg-white text-slate-900 antialiased selection:bg-indigo-500 selection:text-white">
        <RegisterSW />
        <main className="mobile-app-shell">{children}</main>
      </body>
    </html>
  );
}
