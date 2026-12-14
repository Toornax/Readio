import '@/ui/control-panel.css';
import { mountControlPanel } from '@/ui/control-panel';

mountControlPanel({
  mode: 'sidebar',
  root: document.getElementById('app')!,
});
