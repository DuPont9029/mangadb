class MangaManager {
  constructor() {
    this.db = null;
    this.s3 = null;
    this.bucketName = "s3db";
    this.fileName = null; // Sarà impostato dinamicamente
    this.isInitialized = false;
    this.isHandlingSchemaConflict = false;
    // true solo se il DB remoto è stato letto (o non esiste ancora):
    // finché è false non si scrive su S3, per non sovrascrivere la collezione
    this.remoteLoaded = false;
  }

  assertRemoteLoaded() {
    if (!this.remoteLoaded) {
      throw new Error(
        "Database non caricato da S3: salvataggio bloccato per non sovrascrivere i dati. Ricarica la pagina o rifai il login.",
      );
    }
  }

  // Inizializza DuckDB e S3
  async initialize() {
    if (this.isInitialized) return;

    try {
      // Aspetta che DuckDB sia disponibile
      while (!window.duckdb) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      // Inizializza DuckDB con la nuova API
      const JSDELIVR_BUNDLES = duckdb.getJsDelivrBundles();
      const bundle = await duckdb.selectBundle(JSDELIVR_BUNDLES);

      const worker = await duckdb.createWorker(bundle.mainWorker);
      const logger = new duckdb.ConsoleLogger();
      this.db = new duckdb.AsyncDuckDB(logger, worker);
      await this.db.instantiate(bundle.mainModule, bundle.pthreadWorker);

      // Ottieni client S3
      this.s3 = authManager.getS3Client();
      if (!this.s3) {
        throw new Error("Client S3 non disponibile");
      }

      // Ottieni il nome del file dalle credenziali
      this.fileName = authManager.getDbFilename();
      console.log(`Utilizzando file database: ${this.fileName}`);

      // Crea la tabella se non esiste
      await this.createTable();

      // Carica i dati esistenti
      await this.loadFromS3();

      this.isInitialized = true;
      console.log("MangaManager inizializzato con successo");
    } catch (error) {
      console.error("Errore nell'inizializzazione:", error);
      throw error;
    }
  }

  // Crea la tabella manga
  async createTable() {
    const conn = await this.db.connect();
    try {
      await conn.query(`
                CREATE SEQUENCE IF NOT EXISTS manga_id_seq START 1
            `);

      await conn.query(`
                CREATE TABLE IF NOT EXISTS manga (
                    id INTEGER PRIMARY KEY DEFAULT nextval('manga_id_seq'),
                    nome VARCHAR NOT NULL,
                    link VARCHAR NOT NULL UNIQUE,
                    started BOOLEAN DEFAULT FALSE,
                    status VARCHAR DEFAULT 'unread',
                    chapter_read REAL DEFAULT 0.0,
                    last_updated TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    fallbacks VARCHAR DEFAULT '[]'
                )
            `);

      try {
        await conn.query(`
            ALTER TABLE manga ADD COLUMN fallbacks VARCHAR DEFAULT '[]'
        `);
      } catch (error) {
        // La colonna esiste già, ignora l'errore
      }
    } finally {
      await conn.close();
    }
  }

  // Versione corretta del caricamento
  async loadFromS3() {
    try {
      const params = {
        Bucket: this.bucketName,
        Key: this.fileName,
      };

      const data = await this.s3.getObject(params).promise();
      const parquetData = new Uint8Array(data.Body);

      await this.db.registerFileBuffer(this.fileName, parquetData);

      const conn = await this.db.connect();
      try {
        // Prima verifica la struttura del file Parquet
        const schemaResult = await conn.query(`
                    DESCRIBE SELECT * FROM read_parquet('${this.fileName}') LIMIT 1
                `);

        console.log("Schema del file Parquet:", schemaResult.toArray());
        const schema = schemaResult.toArray();
        const hasStatus = schema.some(
          (row) => row.column_name === "status" || row.name === "status",
        );
        const hasFallbacks = schema.some(
          (row) => row.column_name === "fallbacks" || row.name === "fallbacks",
        );

        // Verifica se ci sono dati validi nel file
        const checkResult = await conn.query(`
                    SELECT COUNT(*) as count 
                    FROM read_parquet('${this.fileName}') 
                    WHERE nome IS NOT NULL AND nome != '' 
                    AND link IS NOT NULL AND link != ''
                `);

        const validRowCount = checkResult.toArray()[0].count;

        if (validRowCount > 0) {
          // Costruisci la query di selezione in base alla presenza della colonna status
          const statusSelect = hasStatus
            ? "COALESCE(status, CASE WHEN started = true THEN 'reading' ELSE 'unread' END) as status"
            : "CASE WHEN started = true THEN 'reading' ELSE 'unread' END as status";

          const fallbacksSelect = hasFallbacks
            ? "COALESCE(fallbacks, '[]') as fallbacks"
            : "'[]' as fallbacks";

          // Inserisci i dati gestendo correttamente i NULL
          await conn.query(`
                        INSERT INTO manga (nome, link, started, status, chapter_read, last_updated, fallbacks)
                        SELECT 
                            TRIM(nome) as nome,
                            TRIM(link) as link,
                            COALESCE(started, false) as started,
                            ${statusSelect},
                            COALESCE(chapter_read, 0.0) as chapter_read,
                            COALESCE(last_updated, CURRENT_TIMESTAMP) as last_updated,
                            ${fallbacksSelect}
                        FROM read_parquet('${this.fileName}')
                        WHERE nome IS NOT NULL AND nome != '' AND TRIM(nome) != ''
                        AND link IS NOT NULL AND link != '' AND TRIM(link) != ''
                        ON CONFLICT (link) DO NOTHING
                    `);

          console.log(`Caricati ${validRowCount} manga validi da S3`);
        } else {
          console.log("Nessun dato valido trovato nel file Parquet");
        }
      } finally {
        await conn.close();
      }
      this.remoteLoaded = true;
    } catch (error) {
      if (error.code === "NoSuchKey") {
        this.remoteLoaded = true;
        console.log(
          "File Parquet non trovato su S3, inizializzo con tabella vuota",
        );
      } else {
        console.error("Errore nel caricamento da S3:", error);
        // Previeni il loop infinito
        if (
          !this.isHandlingSchemaConflict &&
          (error.message.includes("schema") ||
            error.message.includes("column") ||
            error.message.includes("Binder Error") ||
            error.message.includes("NOT NULL constraint"))
        ) {
          console.log(
            "Ricreando la tabella per risolvere conflitti di schema...",
          );
          await this.handleSchemaConflict();
        }
        if (!this.remoteLoaded) {
          throw new Error(
            "impossibile caricare il database da S3: " + error.message,
          );
        }
      }
    }
  }

  // Metodo corretto per gestire conflitti di schema
  async handleSchemaConflict() {
    if (this.isHandlingSchemaConflict) {
      console.log("Gestione conflitto schema già in corso, saltando...");
      return;
    }

    this.isHandlingSchemaConflict = true;

    try {
      const conn = await this.db.connect();
      try {
        // Elimina la tabella esistente
        await conn.query("DROP TABLE IF EXISTS manga");
        await conn.query("DROP SEQUENCE IF EXISTS manga_id_seq");

        // Ricrea la tabella con la struttura corretta
        await this.createTable();

        console.log("Tabella ricreata con successo");

        // Prova a caricare solo i dati validi dal Parquet
        try {
          const params = {
            Bucket: this.bucketName,
            Key: this.fileName,
          };

          const data = await this.s3.getObject(params).promise();
          const parquetData = new Uint8Array(data.Body);

          await this.db.registerFileBuffer(this.fileName, parquetData);

          // Inserisci solo i dati validi, ignorando l'ID dal file
          // Verifica presenza colonna status anche qui se possibile, o usa default
          // Per semplicità qui assumiamo che se c'è conflitto stiamo provando a recuperare il possibile
          // Proveremo a leggere status se esiste, altrimenti deriviamo

          let hasStatus = false;
          let hasFallbacks = false;
          try {
            const schemaCheck = await conn.query(
              `DESCRIBE SELECT * FROM read_parquet('${this.fileName}') LIMIT 1`,
            );
            const schema = schemaCheck.toArray();
            hasStatus = schema.some(
              (row) => row.column_name === "status" || row.name === "status",
            );
            hasFallbacks = schema.some(
              (row) =>
                row.column_name === "fallbacks" || row.name === "fallbacks",
            );
          } catch (e) {
            console.log(
              "Impossibile verificare schema parquet in recovery:",
              e,
            );
          }

          const statusSelect = hasStatus
            ? "COALESCE(status, CASE WHEN started = true THEN 'reading' ELSE 'unread' END) as status"
            : "CASE WHEN started = true THEN 'reading' ELSE 'unread' END as status";

          const fallbacksSelect = hasFallbacks
            ? "COALESCE(fallbacks, '[]') as fallbacks"
            : "'[]' as fallbacks";

          await conn.query(`
                        INSERT INTO manga (nome, link, started, status, last_updated, fallbacks)
                        SELECT 
                            TRIM(nome) as nome,
                            TRIM(link) as link,
                            COALESCE(started, false) as started,
                            ${statusSelect},
                            COALESCE(last_updated, CURRENT_TIMESTAMP) as last_updated,
                            ${fallbacksSelect}
                        FROM read_parquet('${this.fileName}')
                        WHERE nome IS NOT NULL AND nome != '' AND TRIM(nome) != ''
                        AND link IS NOT NULL AND link != '' AND TRIM(link) != ''
                    `);

          this.remoteLoaded = true;
          console.log(
            "Dati ricaricati con successo dopo la ricreazione della tabella",
          );
        } catch (loadError) {
          console.log(
            "Impossibile ricaricare i dati dal Parquet, continuando con tabella vuota:",
            loadError.message,
          );
        }
      } finally {
        await conn.close();
      }
    } catch (error) {
      console.error("Errore nella ricreazione della tabella:", error);
    } finally {
      this.isHandlingSchemaConflict = false;
    }
  }

  // Salva i dati su S3 (versione semplificata)
  async saveToS3() {
    try {
      this.assertRemoteLoaded();
      const conn = await this.db.connect();

      try {
        // Esporta i dati in formato Parquet
        await conn.query(`
                    COPY (SELECT * FROM manga ORDER BY id) 
                    TO '${this.fileName}' (FORMAT PARQUET)
                `);
      } finally {
        await conn.close();
      }

      // Leggi il file generato direttamente
      const parquetBuffer = await this.db.copyFileToBuffer(this.fileName);

      if (parquetBuffer) {
        // Carica su S3
        const params = {
          Bucket: this.bucketName,
          Key: this.fileName,
          Body: parquetBuffer,
          ContentType: "application/octet-stream",
        };

        await this.s3.upload(params).promise();
        console.log("Dati salvati su S3 con successo");
      } else {
        throw new Error("Impossibile leggere il file Parquet generato");
      }
    } catch (error) {
      console.error("Errore nel salvataggio su S3:", error);
      throw error;
    }
  }

  async addManga(
    nome,
    link,
    started = false,
    chapterRead = 0,
    status = "unread",
    fallbacks = "[]",
  ) {
    const conn = await this.db.connect();
    try {
      // Sincronizza started e status
      if (started && status === "unread") status = "reading";
      started = status === "reading";

      // Escape delle virgolette singole per sicurezza SQL
      const escapedNome = nome.replace(/'/g, "''");
      const escapedLink = link.replace(/'/g, "''");
      const escapedFallbacks = fallbacks.replace(/'/g, "''");

      await conn.query(`
                INSERT INTO manga (nome, link, started, status, chapter_read, fallbacks)
                VALUES ('${escapedNome}', '${escapedLink}', ${started}, '${status}', ${chapterRead}, '${escapedFallbacks}')
            `);

      // Salva automaticamente su S3 dopo l'aggiunta
      await this.saveToS3();

      return true;
    } catch (error) {
      console.error("Errore nell'aggiunta del manga:", error);
      return false;
    } finally {
      await conn.close();
    }
  }

  async deleteManga(link) {
    const conn = await this.db.connect();
    try {
      const escapedLink = link.replace(/'/g, "''");
      await conn.query(`DELETE FROM manga WHERE link = '${escapedLink}'`);
    } finally {
      await conn.close();
    }

    // Ricompatta gli ID dopo l'eliminazione
    await this.recompactIds();

    // Salva automaticamente su S3 dopo l'eliminazione e ricompattazione
    await this.saveToS3();
  }

  async updateMangaStarted(link) {
    const conn = await this.db.connect();
    try {
      const escapedLink = link.replace(/'/g, "''");
      const updateTime = new Date().toISOString();

      // Logica Inserisci Nuovo -> Elimina Vecchio anche qui
      await conn.query(`
                INSERT INTO manga (id, nome, link, started, status, chapter_read, last_updated, fallbacks)
                SELECT 
                    (SELECT COALESCE(MAX(id), 0) + 1 FROM manga),
                    nome, 
                    link, 
                    NOT started, 
                    CASE WHEN started THEN 'unread' ELSE 'reading' END,
                    chapter_read,
                    '${updateTime}',
                    fallbacks
                FROM manga 
                WHERE link = '${escapedLink}'
            `);

      await conn.query(`
                DELETE FROM manga 
                WHERE link = '${escapedLink}' 
                AND id != (SELECT MAX(id) FROM manga WHERE link = '${escapedLink}')
            `);

      // Ricompatta gli ID
      await this.recompactIds();

      // Salva automaticamente su S3
      await this.saveToS3();

      return true;
    } catch (error) {
      console.error("Errore nell'aggiornamento dello stato:", error);
      throw error;
    } finally {
      await conn.close();
    }
  }

  async updateManga(
    id,
    nome,
    link,
    started,
    chapterRead = 0,
    lastUpdated = null,
    status = null,
    fallbacks = "[]",
  ) {
    const conn = await this.db.connect();
    try {
      const updateTime = lastUpdated || new Date().toISOString();
      // Escape delle virgolette singole per sicurezza SQL
      const escapedNome = nome.replace(/'/g, "''");
      const escapedLink = link.replace(/'/g, "''");
      const escapedFallbacks = fallbacks.replace(/'/g, "''");

      // Logic to sync started and status
      if (status === null) {
        // If status not provided, derive from started
        status = started ? "reading" : "unread";
      } else {
        // If status provided, sync started
        started = status === "reading";
      }

      // Invece di usare UPDATE che può causare constraint errors in DuckDB,
      // usiamo la logica di Copia Dati -> Elimina Vecchio -> Inserisci Nuovo per evitare
      // di violare il constraint UNIQUE sul campo 'link' durante la sovrapposizione.

      // 1. Leggi i vecchi dati che non sono stati forniti nell'update
      const oldRecordQuery = await conn.query(
        `SELECT started, status, chapter_read, last_updated, fallbacks FROM manga WHERE id = ${id}`,
      );
      const oldRecord = oldRecordQuery.toArray()[0];

      if (!oldRecord) {
        throw new Error("Record originale non trovato");
      }

      // 2. Elimina il record originale PRIMA di inserire quello nuovo
      await conn.query(`
                DELETE FROM manga 
                WHERE id = ${id}
            `);

      // 3. Inserisci il nuovo record con il nuovo id e i nuovi dati (o vecchi se non modificati)
      await conn.query(`
                INSERT INTO manga (id, nome, link, started, status, chapter_read, last_updated, fallbacks)
                VALUES (
                    (SELECT COALESCE(MAX(id), 0) + 1 FROM manga), 
                    '${escapedNome}', 
                    '${escapedLink}',
                    ${started}, 
                    '${status}',
                    ${chapterRead},
                    '${updateTime}',
                    '${escapedFallbacks}'
                )
            `);

      // Ricompatta gli ID in modo pulito
      await this.recompactIds();

      // Salva le modifiche su S3
      await this.saveToS3();

      return true;
    } catch (error) {
      console.error("Errore nell'aggiornamento del manga:", error);
      throw error;
    } finally {
      await conn.close();
    }
  }

  async getAllManga() {
    const conn = await this.db.connect();
    try {
      const result = await conn.query(
        "SELECT * FROM manga ORDER BY last_updated DESC",
      );
      return result.toArray();
    } catch (error) {
      console.error("Errore nel recupero dei manga:", error);
      return [];
    } finally {
      await conn.close();
    }
  }

  async searchManga(searchTerm) {
    const conn = await this.db.connect();
    try {
      const result = await conn.query(
        `
                SELECT * FROM manga 
                WHERE nome ILIKE ? OR link ILIKE ?
                ORDER BY last_updated DESC
            `,
        [`%${searchTerm}%`, `%${searchTerm}%`],
      );
      return result.toArray();
    } catch (error) {
      console.error("Errore nella ricerca:", error);
      return [];
    } finally {
      await conn.close();
    }
  }

  async getStats() {
    const conn = await this.db.connect();
    try {
      const result = await conn.query(`
                SELECT 
                    COUNT(*) as total,
                    COUNT(CASE WHEN status = 'reading' OR (status IS NULL AND started = true) THEN 1 END) as reading,
                    COUNT(CASE WHEN status = 'unread' OR (status IS NULL AND started = false) THEN 1 END) as unread,
                    COUNT(CASE WHEN status = 'planning' THEN 1 END) as planning,
                    COUNT(CASE WHEN status = 'dropped' THEN 1 END) as dropped,
                    COUNT(CASE WHEN status = 'completed' THEN 1 END) as completed
                FROM manga
            `);
      const row = result.toArray()[0];
      // Backward compatibility mapping
      return {
        total: row.total,
        started: row.reading, // Keep for legacy
        not_started: row.unread, // Keep for legacy
        reading: row.reading,
        unread: row.unread,
        planning: row.planning,
        dropped: row.dropped,
        completed: row.completed,
      };
    } catch (error) {
      console.error("Errore nel calcolo delle statistiche:", error);
      return {
        total: 0,
        started: 0,
        not_started: 0,
        reading: 0,
        unread: 0,
        planning: 0,
        dropped: 0,
        completed: 0,
      };
    } finally {
      await conn.close();
    }
  }

  async recompactIds() {
    const conn = await this.db.connect();
    try {
      // Crea una tabella temporanea con ID ricompattati
      await conn.query(`
                CREATE TEMPORARY TABLE manga_temp AS 
                SELECT 
                    ROW_NUMBER() OVER (ORDER BY id) as new_id,
                    nome, link, started, status, chapter_read, last_updated, fallbacks
                FROM manga
                ORDER BY id
            `);

      // Svuota la tabella originale
      await conn.query("DELETE FROM manga");

      // Reinserisci i dati con ID ricompattati
      await conn.query(`
                INSERT INTO manga (id, nome, link, started, status, chapter_read, last_updated, fallbacks)
                SELECT new_id, nome, link, started, status, chapter_read, last_updated, fallbacks
                FROM manga_temp
            `);

      // Aggiorna la sequenza
      const maxIdResult = await conn.query(
        "SELECT MAX(id) as max_id FROM manga",
      );
      const maxId = maxIdResult.toArray()[0].max_id || 0;
      await conn.query(`ALTER SEQUENCE manga_id_seq RESTART WITH ${maxId + 1}`);

      console.log("ID ricompattati con successo");
    } catch (error) {
      console.error("Errore nella ricompattazione degli ID:", error);
    } finally {
      await conn.close();
    }
  }

  // Nuova funzione per il backup
  async createBackup(customBucketName = null) {
    try {
      this.assertRemoteLoaded();
      const targetBucket = customBucketName || this.bucketName;
      const backupFileName = `backup_${this.fileName}`;

      const conn = await this.db.connect();

      try {
        // Esporta i dati in formato Parquet per il backup
        await conn.query(`
                     COPY (SELECT * FROM manga ORDER BY id) 
                     TO '${backupFileName}' (FORMAT PARQUET)
                 `);
      } finally {
        await conn.close();
      }

      // Leggi il file di backup generato
      const parquetBuffer = await this.db.copyFileToBuffer(backupFileName);

      if (parquetBuffer) {
        // Carica il backup su S3
        const params = {
          Bucket: targetBucket,
          Key: backupFileName,
          Body: parquetBuffer,
          ContentType: "application/octet-stream",
        };

        await this.s3.upload(params).promise();
        console.log(`Backup salvato su S3 con successo: ${backupFileName}`);
        return backupFileName;
      } else {
        throw new Error("Impossibile leggere il file di backup generato");
      }
    } catch (error) {
      console.error("Errore nella creazione del backup:", error);
      throw error;
    }
  }
}

const mangaManager = new MangaManager();
