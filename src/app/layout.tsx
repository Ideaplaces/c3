import type { Metadata, Viewport } from 'next'
import localFont from 'next/font/local'
import { PostHogProvider } from './posthog-provider'
import './globals.css'

// Self-hosted variable files (google/fonts, subset to latin, latin-ext and cyrillic).
// next/font/google fetches from Google at build time, and a bad response there failed
// the 2026-12-04 deploy with nothing changed in C3.
const roboto = localFont({ src: './fonts/roboto-wght.woff2', weight: '100 900', variable: '--font-roboto' })
const montserrat = localFont({ src: './fonts/montserrat-wght.woff2', weight: '100 900', variable: '--font-montserrat' })
const jetbrainsMono = localFont({ src: './fonts/jetbrains-mono-wght.woff2', weight: '100 800', variable: '--font-jetbrains' })

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
}

export const metadata: Metadata = {
  title: 'C3 — Claude Code, from any browser',
  description: 'Remote Claude Code sessions and autonomous agents triggered by Discord and Slack. Open source.',
  icons: {
    icon: '/favicon.ico',
    apple: '/apple-icon.png',
  },
  openGraph: {
    title: 'C3 — Claude Code, from any browser',
    description: 'Remote Claude Code sessions and autonomous agents triggered by Discord and Slack. Open source.',
    siteName: 'C3',
  },
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en">
      <body className={`${roboto.variable} ${montserrat.variable} ${jetbrainsMono.variable} antialiased`}>
        <PostHogProvider>
          {children}
        </PostHogProvider>
      </body>
    </html>
  )
}
