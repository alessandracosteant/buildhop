# buildhop

![I piani gratuiti di nove servizi CI disegnati come il gioco della campana: un sasso segna quello esaurito e la build lo salta.](site/og.png)

**Lancia build iOS con i piani gratuiti di nove servizi CI e passa al successivo quando la quota finisce.**

[English](README.md) · [Configurare i provider](docs/providers.md) · [Firma Apple](docs/signing.md) · [Architettura](docs/architecture.md)

Ogni servizio CI regala qualche minuto di macOS al mese. buildhop legge quanto resta su ciascuno, lancia la build dove c'è più spazio e cambia servizio quando la quota è esaurita. Non servono un Mac né un piano a pagamento. Funziona con progetti Expo, React Native, Flutter e Swift nativo.

```console
$ buildhop build
Job bh-3f9c0a7d21e4: simulator build of 8c1f2ab (main)

-> github
     cost      c = $1.12
     quota     r = $12.00 - $0.00 = $12.00, r/Q = 100%
   codemagic
     cost      c = 18 min
     quota     r = 250 min - 10 min = 240 min, r/Q = 96%

github answered QUOTA_EXCEEDED: Monthly spending limit reached
Trying the next provider.

Started on codemagic
codemagic: RUNNING
codemagic: SUCCESS

Built on codemagic.
Checksum verified against the build machine.
```

L'output è abbreviato: quello vero mostra anche durate, fonti e date di reset.

> [!IMPORTANT]
> **Stato del progetto: 0.1, una prima versione.** GitHub Actions ha eseguito una [build vera](https://github.com/alessandracosteant/buildhop-sample/actions/runs/51591701138) di una [piccola app SwiftUI](https://github.com/alessandracosteant/buildhop-sample) per il simulatore. Gli altri otto adapter sono scritti a partire dalla documentazione ufficiale e testati solo con risposte simulate. La firma Apple non è ancora stata eseguita su un Mac vero. I dettagli sono in [Cosa è stato provato](#cosa-è-stato-provato). Le segnalazioni sono benvenute.

## Per iniziare

Servono Node.js 22.12 o successivo e Git. buildhop non è ancora su npm, quindi si installa dai sorgenti:

```sh
git clone https://github.com/alessandracosteant/buildhop.git
cd buildhop
npm ci && npm run build && npm link
buildhop demo   # provider simulati: senza account e senza rete
```

Poi, nella repository della tua app:

```sh
buildhop init --provider github codemagic   # riconosce l'app e scrive i file per la CI
git add . && git commit -m "ci: add buildhop" && git push
buildhop login codemagic                    # per GitHub usa la sessione di "gh"
buildhop doctor                             # controlla tutto, non avvia nulla
buildhop build --dry-run                    # mostra la scelta e il calcolo
buildhop build
```

L'app arriva in `buildhop-output/<job>/`. [docs/providers.md](docs/providers.md) (in inglese) spiega cosa impostare su ogni sito.

## Quote gratuite

<!-- quotas:start -->

| Provider        | Quota gratuita | Circa              | Reset                      | Target                                  | Può addebitare?                    | Verificata                                                                                       |
| --------------- | -------------- | ------------------ | -------------------------- | --------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| GitHub Actions  | $12            | 193 min di macOS   | ciclo di fatturazione      | simulator, unsigned, signed, testflight | Solo se lo attivi                  | [2026-12-24](https://docs.github.com/en/billing/concepts/product-billing/github-actions)         |
| Expo EAS Build  | 15 build       | -                  | 1° del mese                | simulator, signed, testflight           | No                                 | [2026-12-24](https://expo.dev/pricing)                                                           |
| Codemagic       | 250 minuti     | 250 min di macOS   | 1° del mese                | simulator, unsigned, signed, testflight | Solo se lo attivi                  | [2026-12-24](https://docs.codemagic.io/billing/pricing/)                                         |
| Bitrise         | 500 minuti     | 500 min di macOS   | ciclo di fatturazione      | simulator, unsigned, signed, testflight | Solo se lo attivi                  | [2026-12-24](https://bitrise.io/pricing)                                                         |
| CircleCI        | 30.000 crediti | 150 min di macOS   | ciclo di fatturazione      | simulator, unsigned, signed, testflight | No                                 | [2026-12-24](https://circleci.com/pricing/price-list/)                                           |
| Azure Pipelines | 1.800 minuti   | 1.800 min di macOS | ciclo di fatturazione      | simulator, unsigned, signed, testflight | Solo se lo attivi                  | [2026-12-24](https://learn.microsoft.com/en-us/azure/devops/pipelines/licensing/concurrent-jobs) |
| Semaphore       | $15            | 166 min di macOS   | ciclo di fatturazione      | simulator, unsigned, signed, testflight | Non è chiaro: non aggiungere carte | [2026-12-24](https://semaphore.io/pricing)                                                       |
| Xcode Cloud     | 1.500 minuti   | 1.500 min di macOS | ciclo di fatturazione      | simulator, signed, testflight           | Solo se lo attivi                  | [2026-12-24](https://developer.apple.com/xcode-cloud/)                                           |
| Appcircle ⚠️    | 20 build       | -                  | data indicata dal provider | simulator, unsigned, signed, testflight | Non è chiaro: non aggiungere carte | [2026-12-24](https://appcircle.io/pricing)                                                       |

<!-- quotas:end -->

La tabella è generata da [`providers.json`](providers.json), dove ogni limite ha la sua fonte e la data di verifica. "Circa" divide la quota per il prezzo della macchina macOS usata da buildhop. ⚠️ indica un adapter sperimentale.

- **GitHub Actions**: la quota vale per le repository private. In quelle pubbliche i runner standard sono gratuiti, quindi buildhop prova prima GitHub.
- **Expo EAS** compila solo progetti Expo e React Native. Il piano Free è per progetti hobby, di studio o che non hanno ancora ricavi.
- **Xcode Cloud** è incluso nell'Apple Developer Program, che è a pagamento.

### Evitare addebiti

buildhop non attiva mai piani a pagamento, ma non può vedere tutte le impostazioni dei tuoi account. Prima di iniziare:

- **GitHub**: imposta a 0 $ il budget di Actions e attiva "Stop usage when budget limit is reached".
- **Codemagic**: lascia disattivata la fatturazione. **Bitrise**: lascia disattivato il pay-as-you-go.
- **Azure**: lascia a 0 il numero di job paralleli a pagamento.
- **Semaphore, Appcircle**: non aggiungere metodi di pagamento.
- **EAS**: non devi fare nulla. buildhop rifiuta gli account con un piano a pagamento.

`buildhop init` e `buildhop doctor` ripetono questi consigli per i servizi che usi.

## Comandi

| Comando                                 | Cosa fa                                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `init`                                  | Riconosce Expo, React Native, Flutter o Swift e scrive `buildhop.json` e i file per la CI. Non sovrascrive mai un file scritto da te. |
| `login <provider>`, `logout <provider>` | Salva o elimina un token nel keychain di sistema.                                                                                     |
| `quota`                                 | Mostra quanto resta su ogni provider. `--json` per gli script.                                                                        |
| `build`                                 | Compila il commit corrente. `--dry-run` mostra la scelta, `--target` e `--provider` la cambiano.                                      |
| `status [job]`                          | Elenca i job recenti o ne mostra uno.                                                                                                 |
| `download [job]`                        | Scarica i file prodotti e ne controlla lo SHA-256.                                                                                    |
| `cancel [job]`                          | Annulla una build in corso.                                                                                                           |
| `doctor`                                | Controlla repository, credenziali e quote.                                                                                            |
| `demo`                                  | Mostra un cambio di provider simulato.                                                                                                |

Codici di uscita: `0` riuscito, `1` fallito, `2` nessun provider disponibile, `3` una build potrebbe essere ancora attiva.

buildhop compila il commit che hai pubblicato, non la cartella di lavoro. Se ci sono modifiche senza commit o senza push, si ferma.

## Come avviene la scelta

```mermaid
flowchart TD
  A[buildhop build] --> B[Legge la quota di ogni provider]
  B --> C{C'è un provider che supporta<br/>il progetto, con r ≥ c?}
  C -- no --> D[Mostra il prossimo reset]
  C -- sì --> E[Prende la quota r / Q più alta]
  E --> F[Avvia la build]
  F --> G{Risultato}
  G -- SUCCESS --> H[Scarica e verifica]
  G -- BUILD_FAILED --> I[Si ferma: fallirebbe anche altrove]
  G -- "QUOTA_EXCEEDED o PROVIDER_ERROR" --> J{La vecchia build è finita di sicuro?}
  J -- sì --> K[Esclude questo provider] --> C
  J -- no --> L[Si ferma: mai due build uguali]
```

- **Quota residua**: `r = Q - u`, nell'unità del provider. Il consumo `u` viene dall'API, se lo espone. Altrimenti è la somma delle build passate, indicata come stima.
- **Durata prevista**: `m = 0.3 x + 0.7 m`, aggiornata dopo ogni build riuscita di quest'app su quel provider. La deviazione `s` si aggiorna allo stesso modo.
- **Costo prudente**: `c` vale 1 build, oppure `m + 2s` minuti, oppure `(m + 2s) × prezzo`.
- **Scelta**: il valore `r / Q` più alto tra i provider con `r ≥ c`. A parità, quello con il reset più vicino.

Ogni provider viene provato al massimo una volta per job. Un errore di compilazione non fa mai cambiare provider: si ripeterebbe e sprecherebbe quota.

Puoi imporre il tuo ordine in `buildhop.json`:

```json
{
  "version": 1,
  "target": "simulator",
  "order": ["codemagic", "github"],
  "providers": {
    "github": { "billingDay": 14 },
    "codemagic": { "appId": "il-tuo-app-id" }
  }
}
```

`billingDay` è il giorno in cui la quota si azzera. Se manca, buildhop dice che la data è sconosciuta invece di inventarla.

## Target e firma Apple

| Target       | Risultato                                             | Apple Developer Program |
| ------------ | ----------------------------------------------------- | ----------------------- |
| `simulator`  | `.app` per il simulatore iOS, in uno zip              | Non serve               |
| `unsigned`   | `.ipa` senza firma, da firmare dopo                   | Non serve               |
| `signed`     | `.ipa` per i dispositivi registrati o per l'App Store | Serve                   |
| `testflight` | `.ipa`, caricata anche su TestFlight                  | Serve                   |

Per l'App Store il caricamento è lo stesso: invii in revisione la build di TestFlight da App Store Connect. EAS e Xcode Cloud non hanno il target `unsigned`. [docs/signing.md](docs/signing.md) (in inglese) spiega dove ogni servizio conserva i certificati.

## Sicurezza

- I token stanno nel keychain di sistema o in variabili d'ambiente. Non finiscono mai in file, log o repository, e tutto l'output è filtrato.
- Ogni token è inviato solo ai server del suo servizio, tramite HTTPS.
- I file per la CI partono solo su richiesta. Il workflow GitHub ha permessi di sola lettura e action fissate a un commit.
- La macchina di build controlla di avere il commit richiesto. I file scaricati sono confrontati con l'hash calcolato lì.
- **Un solo account per servizio.** buildhop non supporta account multipli, non crea account e non aggira i limiti. I termini di molti di questi servizi lo vietano.

Per segnalare un problema vedi [SECURITY.md](SECURITY.md).

## Cosa è stato provato

| Provato              | Come                                                                                                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scheduler e failover | Test unitari e property-based: non sceglie mai un provider non ammissibile e termina sempre                                                                                  |
| GitHub Actions       | Reale: quota, build, stato e download di una build per simulatore ([esecuzione](https://github.com/alessandracosteant/buildhop-sample/actions/runs/51591701138), 2026-12-24) |
| Tutti i nove adapter | Test di contratto con risposte simulate, scritte dalla documentazione ufficiale                                                                                              |
| Riga di comando      | Dall'inizio alla fine, con una vera repository Git e servizi simulati                                                                                                        |
| Script di build      | Logica eseguita su Linux, con Bash 3.2 (la versione di macOS) e 5, con sostituti degli strumenti Apple; ShellCheck                                                           |
| File per la CI       | Controllati con gli schemi ufficiali o pubblicati di GitHub, Codemagic, Bitrise, CircleCI e Azure                                                                            |
| Keychain di sistema  | Reale, solo su Linux                                                                                                                                                         |

| Non ancora provato      |                                                                                                                                                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gli altri otto provider | Ancora nessuna build vera                                                                                                                                                                                       |
| Su un Mac vero          | App Expo, React Native e Flutter, CocoaPods, il target `unsigned`, firma e TestFlight                                                                                                                           |
| Messaggi di quota       | GitHub, Bitrise, CircleCI, Semaphore e Azure non documentano come si presenta una quota esaurita. buildhop riconosce le formule note. Se ne trova un'altra, segnala `PROVIDER_ERROR` e cambia comunque provider |

## Confronto con ios-builder

Anche [MobAI-App/ios-builder](https://github.com/MobAI-App/ios-builder) (MIT, scritto in Go) lancia build iOS con i piani gratuiti, e buildhop deve l'idea a progetti come questo. Non ne riusa il codice.

|                             | buildhop                                                             | ios-builder                                                            |
| --------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Provider                    | Scelto in base alla quota residua                                    | Scelto da te                                                           |
| Quota esaurita              | Passa al provider successivo                                         | Ne scegli un altro tu; per scelta non riprova da solo                  |
| Servizi                     | 9, compresi EAS, CircleCI, Azure, Semaphore, Xcode Cloud e Appcircle | GitHub Actions, Codemagic, Bitrise                                     |
| Cosa compila                | Il commit pubblicato                                                 | Una copia della cartella di lavoro, comprese le modifiche senza commit |
| Preparazione della firma    | I certificati li fornisci tu                                         | Automatica                                                             |
| Condivisione del simulatore | No                                                                   | Sì                                                                     |

Scegli ios-builder se vuoi compilare modifiche non ancora pubblicate o farti preparare la firma.

## Servizi esclusi

Harness, Buildkite, GitLab.com, Cirrus CI, Travis CI, AppVeyor, Buddy, Capawesome, Capgo, Bitbucket Pipelines e Ionic Appflow. Motivi e fonti sono nel [README inglese](README.md#services-left-out).

## Aggiungi un provider

Un provider è un adapter con una sola interfaccia: `supports`, `getQuota`, `trigger`, `findBuild`, `getStatus`, `cancel`, `getArtifact`, `download`, `classifyError`.

1. Leggi la documentazione ufficiale e aggiungi i limiti a `providers.json`, con fonte e data.
2. Aggiungi l'id in `src/providers/catalog.ts`. Da qui TypeScript segnala quasi tutti gli altri punti da completare.
3. Scrivi l'adapter in `src/providers/` estendendo `BaseAdapter`.
4. Aggiungi un caso ai test di contratto in `test/providers/adapters.test.ts`.
5. Esegui `npm run docs:quotas` per aggiornare le tabelle.

La guida completa, in inglese, è in [CONTRIBUTING.md](CONTRIBUTING.md#add-a-provider).

## Licenza

[MIT](LICENSE). buildhop non è affiliato ad Apple né ai servizi citati.
