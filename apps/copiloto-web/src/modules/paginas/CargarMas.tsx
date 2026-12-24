import { Button } from '../../design-system';

export interface CargarMasProps {
  hayMas: boolean;
  cargando: boolean;
  error: boolean;
  onCargarMas: () => void;
  'data-testid': string;
}

/** El pie de una lista paginada (E1.21a): sin más páginas no dibuja nada. */
export function CargarMas({ hayMas, cargando, error, onCargarMas, 'data-testid': testId }: CargarMasProps) {
  if (!hayMas) return null;
  return (
    <>
      {error && (
        <p data-testid={`${testId}-error`} role="alert" style={{ color: 'var(--danger-fg)', fontSize: 12, margin: 0 }}>
          No pudimos traer más. Probá de nuevo.
        </p>
      )}
      <Button variant="ghost" onClick={onCargarMas} disabled={cargando} data-testid={testId}>
        {cargando ? 'Cargando…' : 'Cargar más'}
      </Button>
    </>
  );
}
