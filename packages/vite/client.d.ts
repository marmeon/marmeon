// Types for the virtual modules of `marmeon()`. Add `"@marmeon/vite/client"` to `compilerOptions.types`.

declare module 'virtual:marmeon/pages' {
  /**
   * Every page component (the `.tsx` files under `modules/<module>/views`), keyed by its path from the app root
   * (`/modules/user-profile/views/Show.tsx`) and loaded lazily. Hand it to `resolveModulePages(pages)` of `@marmeon/react`.
   */
  const pages: Record<string, () => Promise<unknown>>;

  export default pages;
}

declare module 'virtual:marmeon/pages/*' {
  /**
   * The page components of the package that declares the namespace (`virtual:marmeon/pages/status`), keyed `<namespace>::<view>`
   * (`status::entries/Edit`) and loaded lazily. See docs/vite.md#packages-with-pages-or-components.
   */
  const pages: Record<string, () => Promise<unknown>>;

  export default pages;
}

declare module 'virtual:marmeon/lang' {
  /**
   * Every language file (`modules/<module>/lang/<locale>.ts` and `lang/<locale>.ts`), keyed by its path from the app root and loaded lazily, one chunk
   * per file, so the browser loads only the locale it shows. Hand it to `createMessageLoader(lang)` of `@marmeon/i18n/messages`.
   */
  const lang: Record<string, () => Promise<unknown>>;

  export default lang;
}

declare module 'virtual:marmeon/lang/*' {
  /**
   * The language files of the installed package with this namespace and an entry (`modules/<namespace>/lang/<locale>.ts` keys, loaded lazily), the app's
   * `lang/<namespace>/<locale>.ts` laid over them key by key. The package's entry hands it to `createMessageLoader(lang)`; the app's own `virtual:marmeon/lang`
   * does not hold these texts.
   */
  const lang: Record<string, () => Promise<unknown>>;

  export default lang;
}

declare module 'virtual:marmeon/routes' {
  /**
   * The named routes the browser knows — hand them to `createMarmeonApp({ routes })` and `createSsrRenderer(…, { routes })`.
   * A client build carries only the names its code writes out. See docs/urls.md#which-routes-the-browser-knows.
   */
  export const routes: Readonly<Record<string, { readonly method: string; readonly path: string }>>;
}

/**
 * Import it in the setup file of a test project with `marmeon({ test: true })` and Vitest 5.1.1 or newer, so the tests and the app they boot share
 * one instance of each package of your workspace. See docs/vite.md#packages-of-your-workspace.
 */
declare module 'virtual:marmeon/test-packages' {}

declare module 'virtual:marmeon/fonts.css' {
  // A stylesheet: a `<family> Fallback` font for each `fonts` entry of `marmeon()` with `family` and `fallback`. Import it
  // from the client entry. See docs/vite.md#fonts.
}

declare module '*?image' {
  /**
   * The image as an `ImageSource` for `<Image>`: built to several widths and formats by `sharp` in a build, the original with its
   * size in development. See docs/images.md#images-of-the-app.
   */
  const image: import('@marmeon/http/page').ImageSource;

  export default image;
}
