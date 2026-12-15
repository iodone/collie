// Mod-local: not a shared copy (see lib/COPIES).
//
// Fill the composer and leave the caret after the last character. A jump into the chat — an Inbox
// Reply's prefill — used to set the value and focus, which left the caret wherever the input put
// it, so the next words landed in the middle of the draft.
export function fillBox(box, text) {
  // The caret goes on a line of its own: what the person types next starts below the reference
  // lines, not at the end of the last one.
  const filled = text.endsWith("\n") ? text : `${text}\n`;
  box.set_value(filled);
  box.focus();
  const end = box.value().length;
  box.set_selected_range({ start: end, end });
}
