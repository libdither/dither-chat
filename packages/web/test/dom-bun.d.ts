// bun-types declares global addEventListener with only Worker events in EventMap, shadowing lib.dom.d.ts's
// WindowEventMap overload when web tests import browser modules that call bare addEventListener(...).
interface EventMap extends WindowEventMap {}
