import { useState } from 'react';
import {
  Binary,
  BookOpen,
  Diff,
  Disc3,
  FileCheck2,
  Gamepad2,
  Languages,
  ShieldCheck,
} from 'lucide-react';
import { crc32 } from './lib/checksums';
import {
  createPatch,
  createSampleRomPair,
  type LoadedFile,
} from './lib/patchFormats';
import { CreatePatchView } from './components/CreatePatchView';
import { ApplyPatchView } from './components/ApplyPatchView';
import { HexEditorView } from './components/HexEditorView';
import { GuideView } from './components/GuideView';
import { NdsTranslatorView } from './components/NdsTranslatorView';
import { WiiRiivolutionView } from './components/WiiRiivolutionView';
import { SwitchMainView } from './components/SwitchMainView';

type ActiveTab = 'nds' | 'switch' | 'wii' | 'create' | 'apply' | 'hex' | 'guide';

const NAV_ITEMS: Array<{
  id: ActiveTab;
  label: string;
  icon: typeof Diff;
}> = [
  { id: 'nds', label: 'Traductor NDS', icon: Languages },
  { id: 'switch', label: 'Switch (main)', icon: Gamepad2 },
  { id: 'wii', label: 'Wii (Riivolution)', icon: Disc3 },
  { id: 'create', label: 'Crear parche', icon: Diff },
  { id: 'apply', label: 'Aplicar parche', icon: FileCheck2 },
  { id: 'hex', label: 'Editor hex', icon: Binary },
  { id: 'guide', label: 'Guía de emuladores', icon: BookOpen },
];

const VIEW_TITLES: Record<ActiveTab, string> = {
  nds: 'Traductor NDS',
  switch: 'Switch (main)',
  wii: 'Wii (Riivolution)',
  create: 'Crear parche',
  apply: 'Aplicar parche',
  hex: 'Editor hex',
  guide: 'Guía de emuladores',
};

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('switch');

  // Shared workspace file state so users can move smoothly between Create, Apply, and Hex Editor
  const [originalFile, setOriginalFile] = useState<LoadedFile | null>(null);
  const [modifiedFile, setModifiedFile] = useState<LoadedFile | null>(null);
  const [applyBaseFile, setApplyBaseFile] = useState<LoadedFile | null>(null);
  const [applyPatchFile, setApplyPatchFile] = useState<LoadedFile | null>(null);
  const [hexSourceFile, setHexSourceFile] = useState<LoadedFile | null>(null);

  const handleLoadSamplePair = () => {
    const sample = createSampleRomPair();
    setOriginalFile(sample.original);
    setModifiedFile(sample.modified);
    if (!hexSourceFile) {
      setHexSourceFile(sample.original);
    }
  };

  const handleLoadSamplePatch = () => {
    const sample = createSampleRomPair();
    const bpsBytes = createPatch(
      'bps',
      sample.original.bytes,
      sample.modified.bytes,
      'Ejemplo de traducción al español',
    );
    setApplyBaseFile(sample.original);
    setApplyPatchFile({
      name: 'isla_perdida_esp.bps',
      bytes: bpsBytes,
      crc32: crc32(bpsBytes),
    });
  };

  const handleLoadSampleHex = () => {
    const sample = createSampleRomPair();
    setHexSourceFile(sample.original);
  };

  const handleSendToApply = (patchFile: LoadedFile) => {
    if (originalFile) {
      setApplyBaseFile(originalFile);
    }
    setApplyPatchFile({
      ...patchFile,
      crc32: crc32(patchFile.bytes),
    });
    setActiveTab('apply');
  };

  const handleSendModifiedToCreate = (orig: LoadedFile, mod: LoadedFile) => {
    setOriginalFile(orig);
    setModifiedFile(mod);
    setActiveTab('create');
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <div className="flex min-h-screen">
        {/* Desktop Sidebar (240px) */}
        <aside className="hidden w-60 shrink-0 flex-col border-r border-slate-200 bg-white md:flex">
          <div className="flex h-14 items-center border-b border-slate-200 px-5">
            <span className="text-base font-bold tracking-tight text-slate-900">
              ForjaROM
            </span>
          </div>

          <nav aria-label="Herramientas" className="flex-1 space-y-1 px-3 py-4">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`flex w-full items-center gap-2.5 whitespace-nowrap rounded-md px-3 py-2 text-left text-sm font-medium transition-colors ${
                    isActive
                      ? 'bg-slate-100 text-blue-700'
                      : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="border-t border-slate-200 px-5 py-4 text-xs leading-relaxed text-slate-500">
            <div className="flex items-center gap-2 font-medium text-slate-700">
              <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
              <span>Procesamiento local</span>
            </div>
            <p className="mt-1">
              Tus archivos nunca salen de este navegador.
            </p>
          </div>
        </aside>

        {/* Main Column */}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Top Bar */}
          <header className="sticky top-0 z-10 flex h-14 items-center justify-between gap-4 border-b border-slate-200 bg-white px-4 sm:px-6 lg:px-8">
            <div className="flex min-w-0 items-center gap-2 text-sm">
              <span className="font-bold tracking-tight text-slate-900 md:hidden">
                ForjaROM
              </span>
              <span className="hidden text-slate-400 md:inline">Herramientas</span>
              <span aria-hidden="true" className="text-slate-300">
                /
              </span>
              <span className="truncate font-medium text-slate-900">
                {VIEW_TITLES[activeTab]}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-3">
              <button
                type="button"
                onClick={() =>
                  setActiveTab(activeTab === 'create' ? 'apply' : 'create')
                }
                className="whitespace-nowrap rounded-md border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
              >
                {activeTab === 'create' ? 'Ir a aplicar parche' : 'Ir a crear parche'}
              </button>
            </div>
          </header>

          {/* Mobile Tabs */}
          <nav
            aria-label="Navegación móvil"
            className="flex gap-1 overflow-x-auto border-b border-slate-200 bg-white px-3 py-2 md:hidden"
          >
            {NAV_ITEMS.map((item) => {
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                    isActive
                      ? 'bg-slate-100 text-blue-700'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>

          {/* Workspace Content */}
          <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
            {activeTab === 'nds' ? (
              <NdsTranslatorView />
            ) : activeTab === 'switch' ? (
              <SwitchMainView />
            ) : activeTab === 'wii' ? (
              <WiiRiivolutionView />
            ) : activeTab === 'create' ? (
              <CreatePatchView
                originalFile={originalFile}
                modifiedFile={modifiedFile}
                onSetOriginal={setOriginalFile}
                onSetModified={setModifiedFile}
                onLoadSample={handleLoadSamplePair}
                onSendToApply={handleSendToApply}
              />
            ) : activeTab === 'apply' ? (
              <ApplyPatchView
                baseFile={applyBaseFile}
                patchFile={applyPatchFile}
                onSetBaseFile={setApplyBaseFile}
                onSetPatchFile={setApplyPatchFile}
                onLoadSamplePatch={handleLoadSamplePatch}
              />
            ) : activeTab === 'hex' ? (
              <HexEditorView
                sourceFile={hexSourceFile}
                onSetSourceFile={setHexSourceFile}
                onLoadSample={handleLoadSampleHex}
                onSendModifiedToCreate={handleSendModifiedToCreate}
              />
            ) : (
              <GuideView />
            )}
          </main>
        </div>
      </div>
    </div>
  );
}
