/**
 * Shared UI design library (`UI_DESIGN_PRINCIPLES.md`):
 * - `Picker`: universal drag-and-click dropdown (horizontal scrub + vertical pull-down + click popover/sheet)
 * - `TimePicker` / `DatePicker` / `DateTimePicker`: drag-and-click time, date, and date+time selectors
 * - `Segmented`: connected hairline segmented control (zero pills)
 */
export { Picker, type PickerOption, type PickerProps } from './Picker.tsx';
export { DatePicker, DateTimePicker, TimePicker } from './TimePicker.tsx';
export { Segmented, type SegmentedOption, type SegmentedProps } from './Segmented.tsx';
