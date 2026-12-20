import { saveAppWarningPreference } from '../../state/appWarnings';

/** Gives the first optional app warning a one-tap future visibility choice. */
export function AppWarningChoice() {
  return (
    <div className="notice-choice">
      <b>Keep showing helpful messages like this?</b>
      <p>Problems from actions you start will still appear.</p>
      <div className="notice-actions">
        <button className="secondary-btn" onClick={() => saveAppWarningPreference('show')}>
          Keep showing
        </button>
        <button className="text-btn" onClick={() => saveAppWarningPreference('hide')}>
          Hide these warnings
        </button>
      </div>
    </div>
  );
}
