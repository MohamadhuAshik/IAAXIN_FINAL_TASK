# Minimal stubs so the upstream Python modules import without Frappe/ERPNext installed.
import sys, types, datetime
class FrappeThrow(Exception): pass
frappe = types.ModuleType("frappe")
frappe._ = lambda s: s
frappe.bold = lambda s: s
def _throw(msg, title=None, **k): raise FrappeThrow(msg)
frappe.throw = _throw
frappe.msgprint = lambda *a, **k: None
frappe._dict = type("_dict", (dict,), {"__getattr__": lambda s, k: s.get(k), "get": dict.get})
fu = types.ModuleType("frappe.utils")
fu.getdate = lambda s: datetime.date.fromisoformat(s)
fu.cint = lambda v: int(v or 0)
fu.get_link_to_form = lambda dt, n: n
frappe.utils = fu
sys.modules["frappe"] = frappe; sys.modules["frappe.utils"] = fu
for m in ["erpnext", "erpnext.stock", "erpnext.stock.get_item_details"]:
    sys.modules[m] = types.ModuleType(m)
sys.modules["erpnext.stock.get_item_details"].sales_doctypes = ["Quotation","Sales Order","Delivery Note","Sales Invoice","POS Invoice"]
sys.modules["erpnext.stock.get_item_details"].purchase_doctypes = ["Material Request","Supplier Quotation","Purchase Order","Purchase Receipt","Purchase Invoice"]
