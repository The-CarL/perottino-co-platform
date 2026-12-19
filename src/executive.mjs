// Only the employee store sets the office marker. Original installations used a fixed employee ID.
export function isChiefExecutive(employee) {
  return employee?.isCeo === true || (employee?.isCeo === undefined && employee?.id === 'ceo');
}
