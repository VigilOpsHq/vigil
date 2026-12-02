import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://vigilops.cloud',
  integrations: [
    starlight({
      title: 'VigilOps',
      description: 'A self-hosted ops agent for your Docker servers.',
      favicon: '/favicon.svg',
      logo: { src: './src/assets/logo.svg', replacesTitle: false },
      // Dark-only, so the light/dark toggle would be a no-op
      components: { ThemeSelect: './src/components/NoThemeSelect.astro' },
      // One dark syntax theme. With the default pair, the light theme's tokens
      // rendered inside the dark code frame at 2.2:1.
      expressiveCode: { themes: ['github-dark'] },
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/VigilOpsHq/vigil' }],
      editLink: { baseUrl: 'https://github.com/VigilOpsHq/vigil/edit/main/website/' },
      customCss: ['./src/styles/theme.css'],
      head: [
        // Runs before Starlight's theme script: the site is dark-only, so pin
        // the stored preference instead of inheriting the OS setting.
        {
          tag: 'script',
          content:
            "try{localStorage.setItem('starlight-theme','dark')}catch(e){};document.documentElement.dataset.theme='dark';",
        },
        { tag: 'link', attrs: { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: true } },
        { tag: 'link', attrs: { rel: 'icon', href: '/favicon.ico', sizes: '32x32' } },
        { tag: 'link', attrs: { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' } },
        { tag: 'link', attrs: { rel: 'manifest', href: '/site.webmanifest' } },
        { tag: 'meta', attrs: { property: 'og:image', content: 'https://vigilops.cloud/social/og.png' } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
        { tag: 'meta', attrs: { name: 'twitter:card', content: 'summary_large_image' } },
        { tag: 'meta', attrs: { name: 'twitter:image', content: 'https://vigilops.cloud/social/og.png' } },
        {
          tag: 'link',
          attrs: {
            rel: 'stylesheet',
            href: 'https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@500;600;700&display=swap',
          },
        },
      ],
      sidebar: [
        {
          label: 'Getting started',
          items: [
            { label: 'What is VigilOps?', slug: 'docs' },
            { label: 'Install', slug: 'docs/install' },
            { label: 'First steps', slug: 'docs/first-steps' },
          ],
        },
        {
          label: 'Guides',
          items: [
            { label: 'VigilOps Cloud', slug: 'docs/guides/cloud' },
            { label: 'Database backups', slug: 'docs/guides/backups' },
            { label: 'Restoring a backup', slug: 'docs/guides/restore' },
            { label: 'Off-server backup storage', slug: 'docs/guides/offsite-storage' },
            { label: 'Finding out why it broke', slug: 'docs/guides/diagnose' },
            { label: 'Noticing a break-in', slug: 'docs/guides/security' },
            { label: 'Monthly report', slug: 'docs/guides/reports' },
            { label: 'Auto-fixes, AI and approvals', slug: 'docs/guides/auto-fixes' },
            { label: 'Deploying apps', slug: 'docs/guides/deploys' },
            { label: 'Updating VigilOps', slug: 'docs/guides/updating' },
            { label: 'Run it from your editor (MCP)', slug: 'docs/guides/mcp' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'CLI commands', slug: 'docs/reference/cli' },
            { label: 'Telegram commands', slug: 'docs/reference/telegram' },
            { label: 'Configuration (.env)', slug: 'docs/reference/configuration' },
            { label: 'Files and paths', slug: 'docs/reference/files' },
          ],
        },
        {
          label: 'Contributing',
          items: [
            { label: 'Developing locally', slug: 'docs/contributing/develop' },
            { label: 'Releasing a version', slug: 'docs/contributing/release' },
          ],
        },
      ],
    }),
  ],
});
