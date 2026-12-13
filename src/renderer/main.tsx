import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { RunFocus } from '@shared/ipc';
import { App } from './App';
import { SettingsWindow } from './SettingsWindow';
import { Welcome } from './Welcome';
import { applyTheme, readTheme } from './theme';
import { applyTextSize, followTextSize, readTextSize } from './textSize';
import '@xyflow/react/dist/style.css';
import './styles.css';

/**
 * One renderer build serves every window; the hash says which: `#welcome`,
 * `#settings`, or `#flow=<id>` for a canvas, with `&run=<id>&call=<seq>` when
 * it opens on a run.
 */
const params = new URLSearchParams(location.hash.slice(1));
const flowId = params.get('flow');
const runId = params.get('run');
const call = Number(params.get('call') ?? Number.NaN);
const focus: RunFocus | undefined = runId ? {runId, ...(Number.isInteger(call) ? {seq: call} : {})} : undefined;

const container = document.getElementById('root');
if (!container) throw new Error('No #root element');

applyTheme(readTheme());
applyTextSize(readTextSize());
followTextSize();

createRoot(container).render(
    <StrictMode>
        {flowId ? (
            <App initialFlowId={flowId} initialFocus={focus}/>
        ) : location.hash === '#settings' ? (
            <SettingsWindow/>
        ) : (
            <Welcome/>
        )}
    </StrictMode>,
);
