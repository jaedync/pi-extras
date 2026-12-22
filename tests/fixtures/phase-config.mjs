export const DISPLAY_SETTINGS_EVENT="pi-extras:tool-display-settings";
export const FOLD_LIVE_EVENT="pi-extras:fold-live";
export const RUN_PHASE_EVENT="pi-extras:run-phase";
export const WORKING_STATUS_EVENT="pi-extras:working-status";
const key=Symbol.for("pi-extras.phase-spinner.test-verbs");
export const setVerbs=value=>{globalThis[key]=value;};
export const readSection=name=>name==="phaseSpinner"?{verbs:globalThis[key]}:{};
