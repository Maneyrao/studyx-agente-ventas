'use client';

import styles from './revision.module.css';

export default function ReviewError({ reset }: { reset: () => void }) {
  return (
    <div className={styles.root} lang="es-AR">
      <main className={styles.main}>
        <h1>No pudimos cargar el panel</h1>
        <p className={styles.empty}>La conversación no cambió. Podés volver a intentar.</p>
        <button className={styles.primary} onClick={reset}>Volver a intentar</button>
      </main>
    </div>
  );
}
