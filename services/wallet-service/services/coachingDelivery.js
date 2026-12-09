// Delivery details for physical add-ons (glucometers, test strips and any other shipped product).
export const PHYSICAL_ADDON_KINDS = Object.freeze(['glucometer', 'glucometer_strips', 'product']);
export const isPhysicalAddonKind = kind => PHYSICAL_ADDON_KINDS.includes(kind);

const bad = message => { throw Object.assign(new Error(message), { status: 400 }); };

function text(value, label, min, max, required = true) {
  const clean = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!clean && !required) return undefined;
  if (clean.length < min || clean.length > max) bad(`Check the delivery ${label}`);
  return clean;
}

// Returns a normalized address with a fixed key order, so equal addresses
// compare equal when a pending checkout is reused.
export function validateDeliveryAddress(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) bad('Add a delivery address');
  const phone = String(input.phone ?? '').replace(/[\s-]/g, '').replace(/^(\+91|91|0)(?=\d{10}$)/, '');
  if (!/^[6-9]\d{9}$/.test(phone)) bad('Check the delivery phone number');
  const pincode = String(input.pincode ?? '').trim();
  if (!/^[1-9]\d{5}$/.test(pincode)) bad('Check the delivery pincode');
  const address = {
    name: text(input.name, 'name', 2, 80),
    phone,
    line1: text(input.line1, 'address', 5, 150),
  };
  const line2 = text(input.line2, 'address line 2', 0, 150, false);
  if (line2) address.line2 = line2;
  address.city = text(input.city, 'city', 2, 60);
  address.state = text(input.state, 'state', 2, 60);
  address.pincode = pincode;
  return address;
}

export const formatDeliveryAddress = address =>
  [address.name, address.phone, address.line1, address.line2, `${address.city}, ${address.state} ${address.pincode}`]
    .filter(Boolean).join(', ');
