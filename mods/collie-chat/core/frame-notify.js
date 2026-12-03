// Log catches and measurement callbacks can arrive several times in one frame. Input and card
// handlers call the context directly, so their feedback is not held behind this coalescer.
export class FrameNotify {
  constructor() {
    this.pending = new Set();
  }

  schedule(context, view) {
    if (this.pending.has(view)) return;
    this.pending.add(view);
    context.timer.after(0, (next) => {
      this.pending.delete(view);
      next.notify();
    });
  }
}
