import { DatabaseSync } from "node:sqlite";

// Durable Object storage stand-in on an in-memory SQLite database.
export function storage() {
  const db = new DatabaseSync(":memory:");
  return {
    sql: {
      exec(query, ...args) {
        const stmt = db.prepare(query);
        const rows = stmt.all(...args);
        return { toArray: () => rows, one: () => rows[0] };
      },
    },
    transactionSync(callback) {
      db.exec("BEGIN");
      try {
        const result = callback();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    setAlarm(time) {
      this.due = time;
    },
    deleteAlarm() {
      this.due = null;
    },
  };
}
