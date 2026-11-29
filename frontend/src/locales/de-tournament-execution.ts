const german: Record<string, string> = {
  'Advanced execution settings': 'Erweiterte Ausführungseinstellungen',
  'Tournament execution': 'Turnierausführung',
  'Execution mode': 'Ausführungsmodus',
  'Tournament executor': 'Turnier ausführen auf',
  'Local server': 'Lokaler Server',
  Automatic: 'Automatisch',
  Sequential: 'Sequenziell',
  Batched: 'Gebündelt',
  'Concurrent games': 'Gleichzeitige Spiele',
  'Maximum inference batch size': 'Maximale Inferenz-Batchgröße',
  'CPU thread limit': 'Obergrenze für CPU-Threads',
  'CPU search process limit': 'Obergrenze für CPU-Suchprozesse',
  'Limits how many games are in progress together. Each game keeps its own board and search tree. Higher values use more memory.':
    'Begrenzt die Anzahl gleichzeitig laufender Spiele. Jedes Spiel hat ein eigenes Brett und einen eigenen Suchbaum. Höhere Werte benötigen mehr Speicher.',
  'Limits the positions in one neural-network forward pass. Only compatible positions are grouped, so batches may be smaller. Larger batches use more device memory.':
    'Begrenzt die Stellungen pro Durchlauf des neuronalen Netzes. Nur kompatible Stellungen werden gebündelt. Größere Batches benötigen mehr Gerätespeicher.',
  'Shares this CPU budget between inference threads and CPU search processes. The executor also respects its available CPUs.':
    'Verteilt das CPU-Budget zwischen Inferenz-Threads und CPU-Suchprozessen. Die verfügbare CPU-Kapazität begrenzt es zusätzlich.',
  'Caps the processes used for classical agents. Set 0 to disable processes. Each process uses CPU time and memory.':
    'Begrenzt die Prozesse für klassische Gegner. Mit 0 läuft die Suche ohne eigene Prozesse. Jeder Prozess benötigt CPU-Zeit und Speicher.',
  'Automatic uses available CPU search processes for classical games and groups neural evaluations on CUDA and OpenVINO GPU. Sequential runs one game at a time for isolated timing comparisons.':
    'Automatisch nutzt verfügbare CPU-Suchprozesse für klassische Spiele und bündelt neuronale Bewertungen auf CUDA- und OpenVINO-GPUs. Sequenziell läuft für isolierte Zeitvergleiche jeweils ein Spiel.',
  'Concurrent searches share resources. Use sequential execution to compare fixed-time searches under isolated conditions.':
    'Gleichzeitige Suchen teilen sich Ressourcen. Nutze den sequenziellen Modus für isolierte Vergleiche mit festen Zeitlimits.',
  'The selected executor must support this device. Automatic device selection uses that executor’s available hardware.':
    'Der gewählte Ausführungsort muss dieses Gerät unterstützen. Die automatische Gerätewahl nutzt die dort verfügbare Hardware.',
  '{games} game slots · CPU thread limit {threads} · search process limit {workers}':
    '{games} Spielplätze · CPU-Thread-Limit {threads} · Suchprozesslimit {workers}',
  'Maximum batch {size}': 'Maximale Batchgröße {size}',
  '{active} active · {pending} pending · {unfinished} unfinished':
    '{active} aktiv · {pending} ausstehend · {unfinished} unvollendet',
  '{count} failed games': '{count} fehlgeschlagene Spiele',
  'Elapsed {duration}': 'Verstrichen {duration}',
  'About {duration} remaining': 'Noch etwa {duration}',
  '{count} games per hour': '{count} Spiele pro Stunde',
  'Mean inference batch {size} · {rate} positions/s':
    'Mittlere Inferenz-Batchgröße {size} · {rate} Stellungen/s',
  'Waiting for the selected worker…': 'Warte auf den gewählten Worker …',
  'Tournament running…': 'Turnier läuft …',
  'Tournament scheduled. Finished games are saved as play progresses.':
    'Turnier eingeplant. Beendete Spiele werden laufend gespeichert.',
  'Select a compatible worker with the requested AI Testing inference capabilities.':
    'Wähle einen kompatiblen Worker, der die gewählten Inferenz-Einstellungen für KI-Tests unterstützt.',
  'The remote tournament process failed. See its worker log.':
    'Der entfernte Turnierprozess ist fehlgeschlagen. Details stehen im Worker-Protokoll.',
  Exact: 'Exakt',
  'Mean inference queue wait {ms} ms': 'Mittlere Wartezeit auf Inferenz {ms} ms',
  'Inference cache hit rate {rate}': 'Inferenz-Cache-Trefferquote {rate}',
};
export default german;
