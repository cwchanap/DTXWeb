// Phaser's EventEmitter extends eventemitter3. Using the base class keeps
// Phaser (which touches `window` while loading) out of SSR graphs that only
// need the bus — e.g. the shared components barrel.
import EventEmitter from 'eventemitter3';

// Used to emit events between Vue components and Phaser scenes
// https://newdocs.phaser.io/docs/3.70.0/Phaser.Events.EventEmitter
export const EventBus = new EventEmitter();
