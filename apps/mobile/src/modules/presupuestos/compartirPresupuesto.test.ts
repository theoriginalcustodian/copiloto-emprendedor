import { Share } from 'react-native';

import { textoPresupuesto, type Presupuesto } from '@copiloto/core';

import { compartirPresupuesto } from './compartirPresupuesto';

function presupuesto(over: Partial<Presupuesto> = {}): Presupuesto {
  return {
    id: 7,
    numero: 12,
    concepto: 'Instalación eléctrica',
    receptor: { nombre: 'Juan Pérez', docTipo: 99, docNro: '', contacto: '' },
    items: [
      { orden: 1, descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '30000.00', codigo: '' },
      { orden: 2, descripcion: 'Materiales', cantidad: '2', precioUnitario: '7500.00', codigo: '' },
    ],
    cantidadItems: 2,
    total: '45000.00',
    docLink: null,
    ...over,
  } as Presupuesto;
}

describe('compartirPresupuesto', () => {
  beforeEach(() => jest.restoreAllMocks());

  it('sin documento de Google comparte el TEXTO del presupuesto', async () => {
    const share = jest.spyOn(Share, 'share').mockResolvedValue({ action: 'sharedAction' });
    await compartirPresupuesto(presupuesto());
    expect(share).toHaveBeenCalledWith(
      { message: textoPresupuesto(presupuesto()), title: 'Presupuesto N° 12' },
      { subject: 'Presupuesto N° 12' },
    );
  });

  it('con documento de Google también manda el texto: su enlace es privado y el cliente no lo puede abrir', async () => {
    const share = jest.spyOn(Share, 'share').mockResolvedValue({ action: 'sharedAction' });
    await compartirPresupuesto(presupuesto({ docLink: 'https://docs.google.com/document/d/abc/edit' }));
    expect(share).toHaveBeenCalledWith(
      { message: textoPresupuesto(presupuesto()), title: 'Presupuesto N° 12' },
      { subject: 'Presupuesto N° 12' },
    );
  });
});
