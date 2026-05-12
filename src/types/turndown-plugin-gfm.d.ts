declare module "turndown-plugin-gfm" {
  import TurndownService from "turndown";

  export type Plugin = TurndownService.Plugin;

  export const gfm: Plugin;
  export const tables: Plugin;
  export const strikethrough: Plugin;
  export const taskListItems: Plugin;
  export const highlightedCodeBlock: Plugin;
}
