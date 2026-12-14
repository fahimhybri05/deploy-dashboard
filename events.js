export class DeployEvents {
  constructor() {
    this.listeners = new Set();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(type, run, message) {
    for (const listener of this.listeners) listener(type, run, message);
  }
}
