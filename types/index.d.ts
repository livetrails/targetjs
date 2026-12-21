export * from "./public.js";
import * as TargetJS from "./public.js";
export default TargetJS;
export as namespace TargetJS;

// The script bundle exposes the same named exports through window.TargetJS.
declare global {
  interface Window {
    TargetJS: typeof TargetJS;
    t?: typeof TargetJS.getTModelById;
  }
}
