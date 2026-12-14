import '@/ui/control-panel.css';
import { mountControlPanel } from '@/ui/control-panel';

mountControlPanel({
  mode: 'popup',
  root: document.getElementById('app')!,
});
