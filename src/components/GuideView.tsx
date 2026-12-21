export function GuideView() {
  const formats = [
    {
      name: 'BPS',
      maxSize: 'Ilimitado',
      checksum: 'CRC32 origen, destino y parche',
      relocation: 'Sí (copia de bloques)',
      bestFor: 'Traducciones, hacks modernos y archivos grandes',
    },
    {
      name: 'IPS',
      maxSize: '16 MB (0xFFFFFF)',
      checksum: 'Ninguna',
      relocation: 'No (offsets fijos)',
      bestFor: 'NES, Game Boy, GBC y SNES clásicos sin reubicar datos',
    },
    {
      name: 'UPS',
      maxSize: 'Ilimitado',
      checksum: 'CRC32 origen, destino y parche',
      relocation: 'No (diferencia XOR)',
      bestFor: 'GBA (muy popular en Fire Emblem) y parches reversibles',
    },
    {
      name: 'xdelta / VCDIFF',
      maxSize: 'Ilimitado',
      checksum: 'Adler-32 opcional',
      relocation: 'Sí (ventana deslizante)',
      bestFor: 'Nintendo DS (.nds), PSP y ROMs grandes (lectura soportada)',
    },
  ];

  const emulators = [
    {
      name: 'melonDS / DeSmuME',
      formats: 'ROM .nds parcheada (vía xdelta/BPS)',
      folder: 'Abrir ROM .nds final',
      steps:
        'Para Nintendo DS los parches suelen distribuirse en .xdelta. Aplícalo primero para generar la copia .nds traducida y ábrela directamente en melonDS o DeSmuME.',
    },
    {
      name: 'RetroArch',
      formats: 'IPS, BPS, UPS',
      folder: 'Misma carpeta que la ROM',
      steps:
        'Nombra el parche exactamente igual que la ROM (por ejemplo juego.bps junto a juego.sfc) y RetroArch lo aplicará al abrir el juego.',
    },
    {
      name: 'mGBA',
      formats: 'IPS, BPS, UPS',
      folder: 'Misma carpeta o menú Archivo',
      steps:
        'Usa Archivo → Cargar parche… o coloca el archivo con el mismo nombre base que la ROM en la misma carpeta.',
    },
    {
      name: 'Snes9x / bsnes',
      formats: 'IPS, BPS',
      folder: 'Misma carpeta que la ROM',
      steps:
        'Mantén el parche junto al archivo .sfc/.smc con el mismo nombre base para carga automática (soft-patching).',
    },
    {
      name: 'Mesen (NES / SNES)',
      formats: 'IPS, BPS, UPS',
      folder: 'Misma carpeta que la ROM',
      steps:
        'Guarda el parche con idéntico nombre que la ROM. Mesen detecta el cambio al iniciar sin alterar tu archivo original.',
    },
    {
      name: 'PCSX2 / Dolphin / PSP',
      formats: 'pnach / Gecko / Action Replay / ISO',
      folder: 'Carpeta de cheats o ISO parcheada',
      steps:
        'Para discos grandes (ISO/CSO/CHD) suelen usarse parches xdelta o archivos de trucos de texto (.pnach, .ini) en la carpeta de cheats del emulador.',
    },
  ];

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          Guía rápida de parches y emuladores
        </h1>
        <p className="mt-1 max-w-2xl text-sm text-slate-600">
          Cómo elegir el formato adecuado y cargar tus parches sin modificar la copia original del juego.
        </p>
      </div>

      {/* Format Comparison Table */}
      <section className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-5 py-4">
          <h2 className="text-sm font-semibold text-slate-900">
            Comparativa de formatos soportados
          </h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-slate-500">
                <th className="whitespace-nowrap px-5 py-2.5 font-medium">Formato</th>
                <th className="whitespace-nowrap px-4 py-2.5 font-medium">Límite de tamaño</th>
                <th className="whitespace-nowrap px-4 py-2.5 font-medium">Verificación</th>
                <th className="whitespace-nowrap px-4 py-2.5 font-medium">Reubicación</th>
                <th className="whitespace-nowrap px-5 py-2.5 font-medium">Uso recomendado</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {formats.map((item) => (
                <tr key={item.name} className="hover:bg-slate-50">
                  <td className="whitespace-nowrap px-5 py-3 font-mono font-semibold text-slate-900">
                    {item.name}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-slate-700">{item.maxSize}</td>
                  <td className="px-4 py-3 text-slate-700">{item.checksum}</td>
                  <td className="px-4 py-3 text-slate-700">{item.relocation}</td>
                  <td className="px-5 py-3 text-slate-600">{item.bestFor}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Emulators List */}
      <section className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-5 py-4">
          <h2 className="text-sm font-semibold text-slate-900">
            Carga automática (soft-patching) por emulador
          </h2>
        </div>
        <div className="divide-y divide-slate-100">
          {emulators.map((emu) => (
            <div key={emu.name} className="grid grid-cols-1 gap-2 px-5 py-4 md:grid-cols-12 md:items-start md:gap-4">
              <div className="md:col-span-3">
                <div className="text-sm font-semibold text-slate-900">{emu.name}</div>
                <div className="mt-0.5 font-mono text-xs text-slate-500">{emu.formats}</div>
              </div>
              <div className="text-xs font-medium text-slate-600 md:col-span-3">
                {emu.folder}
              </div>
              <p className="text-xs leading-relaxed text-slate-600 md:col-span-6">{emu.steps}</p>
            </div>
          ))}
        </div>
      </section>

      {/* NDS Translation Tips */}
      <section className="rounded-lg border border-slate-200 bg-white p-5">
        <h2 className="text-sm font-semibold text-slate-900">
          Cómo traducir un parche en inglés de Nintendo DS (.nds) a español
        </h2>
        <ol className="mt-4 grid grid-cols-1 gap-6 md:grid-cols-3">
          <li className="space-y-1">
            <div className="text-xs font-semibold text-blue-700">01. Aplica el parche inglés</div>
            <p className="text-xs leading-relaxed text-slate-600">
              Si es .xdelta sin compresión secundaria, ábrelo directo en Traductor NDS. Si usa LZMA/DJW, aplícalo primero con Delta Patcher para obtener el .nds en inglés.
            </p>
          </li>
          <li className="space-y-1">
            <div className="text-xs font-semibold text-blue-700">02. Localiza y traduce textos</div>
            <p className="text-xs leading-relaxed text-slate-600">
              Filtra los archivos NitroFS modificados, extrae las cadenas UTF-16LE o ASCII y respeta el límite de bytes para no romper punteros. Si un archivo está comprimido (LZ10/LZ11), usa Tinke o Kuriimu2.
            </p>
          </li>
          <li className="space-y-1">
            <div className="text-xs font-semibold text-blue-700">03. Fuentes, acentos y prueba</div>
            <p className="text-xs leading-relaxed text-slate-600">
              Si el juego muestra símbolos raros en ñ o tildes, pulsa “Quitar acentos” antes de exportar. Prueba el .nds en melonDS o DeSmuME y exporta tu parche .bps/.ups final.
            </p>
          </li>
        </ol>
      </section>
    </div>
  );
}
