/** The stock the sales desk starts with (a small office-supplies shop). Prices are net, in cents, in EUR; VAT is added to an invoice. Edit this file to change what a new desk starts with; an existing desk keeps its own file. */
export type Item = { sku: string; name: string; tags: string[]; stock: number; price_cents: number }

export const CURRENCY = 'EUR'
/** 21 %: the Czech standard VAT rate. */
export const TAX_RATE = 0.21

export const SEED_ITEMS: Item[] = [
  { sku: 'CAB-USBC-1M', name: 'USB-C cable 1 m', tags: ['usb', 'usb-c', 'cable', 'charging'], stock: 240, price_cents: 690 },
  { sku: 'CAB-USBC-2M', name: 'USB-C cable 2 m', tags: ['usb', 'usb-c', 'cable', 'charging'], stock: 120, price_cents: 990 },
  { sku: 'CAB-HDMI-2M', name: 'HDMI cable 2 m', tags: ['hdmi', 'cable', 'video'], stock: 85, price_cents: 850 },
  { sku: 'CAB-ETH-5M', name: 'Ethernet cable Cat6 5 m', tags: ['ethernet', 'network', 'cable', 'cat6', 'lan'], stock: 300, price_cents: 520 },
  { sku: 'MON-27-4K', name: 'Monitor 27 inch 4K', tags: ['monitor', 'screen', 'display', '4k', '27'], stock: 14, price_cents: 31900 },
  { sku: 'MON-24-FHD', name: 'Monitor 24 inch Full HD', tags: ['monitor', 'screen', 'display', 'fhd', '24'], stock: 32, price_cents: 14900 },
  { sku: 'KBD-WL-EN', name: 'Wireless keyboard, English layout', tags: ['keyboard', 'wireless', 'bluetooth'], stock: 58, price_cents: 3900 },
  { sku: 'MSE-WL-ERG', name: 'Wireless ergonomic mouse', tags: ['mouse', 'wireless', 'ergonomic'], stock: 0, price_cents: 2900 },
  { sku: 'DOCK-USBC-9', name: 'Docking station USB-C 9 in 1', tags: ['dock', 'docking', 'station', 'usb-c', 'hub'], stock: 21, price_cents: 8900 },
  { sku: 'HSET-UC', name: 'Headset with microphone, USB', tags: ['headset', 'headphones', 'microphone', 'usb', 'calls'], stock: 47, price_cents: 5400 },
  { sku: 'CAM-FHD', name: 'Webcam Full HD', tags: ['webcam', 'camera', 'video', 'calls'], stock: 26, price_cents: 4500 },
  { sku: 'STD-LAP-AL', name: 'Laptop stand, aluminium', tags: ['laptop', 'stand', 'notebook', 'aluminium'], stock: 66, price_cents: 3200 },
  { sku: 'PWR-STRIP-6', name: 'Power strip 6 sockets with surge protection', tags: ['power', 'strip', 'socket', 'surge'], stock: 73, price_cents: 1900 },
  { sku: 'PAP-A4-5X500', name: 'A4 copy paper, 5 reams of 500 sheets', tags: ['paper', 'a4', 'copy', 'printer', 'ream'], stock: 40, price_cents: 2990 },
  { sku: 'TON-BLK-HP', name: 'Toner cartridge black, for HP LaserJet', tags: ['toner', 'cartridge', 'printer', 'hp', 'black'], stock: 9, price_cents: 6900 },
]
