/// <reference types="vite/types/importMeta.d.ts" />
// Reference ImportMeta alone so vite/client does not also declare the CSS Modules default export.
declare module '*?url' {
  const url: string;
  export default url;
}
declare module '@novnc/novnc' {
  export default class RFB extends EventTarget {
    constructor(target: Element, url: string, options?: Record<string, unknown>);
    scaleViewport: boolean;
    resizeSession: boolean;
    focusOnClick: boolean;
    disconnect(): void;
  }
}
declare module '*.module.css' {
  const classes: Readonly<Record<string, string>>;
  export default classes;
}
declare module '*.css';
