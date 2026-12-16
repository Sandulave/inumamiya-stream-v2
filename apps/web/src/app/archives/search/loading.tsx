import styles from './search.module.css';
export default function Loading() {
  return (
    <main className={styles.page}>
      <p className={styles.content} role="status">
        配信を探しています…
      </p>
    </main>
  );
}
