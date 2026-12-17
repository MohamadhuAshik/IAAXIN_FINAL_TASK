"""
GSTR-3B vectors: upstream GSTR3BOutwardInvoices / GSTR3BInwardInvoices processing and
GSTR3BReport.update_outward_json / update_inward_json / format_values on randomised rows.
Output: test/gstr3b-vectors.json
"""
import ast, importlib, json, os, pathlib, random, sys, types, copy
HERE = pathlib.Path(__file__).resolve().parent; ROOT = HERE.parents[1]
IC = pathlib.Path(os.environ.get("IC_REPO", "../india-compliance")).resolve()
src = open(HERE / "make_gstr1_books_vectors.py").read().split("random.seed(9)")[0]
g = {"__file__": str(HERE / "make_gstr1_books_vectors.py"), "__name__": "setup"}
exec(compile(src, "setup", "exec"), g)
_dict, frappe, C, mod = g["_dict"], g["frappe"], g["C"], g["mod"]
Any = type("Any", (), {"__getattr__": lambda s, k: s, "__call__": lambda s, *a, **k: s})()
mod("frappe.query_builder.custom", ConstantColumn=Any)
sys.modules["frappe.query_builder"].Case = Any
# real is_inter_state_supply / get_source_state_code from overrides/transaction.py
T = IC / "india_compliance/gst_india/overrides/transaction.py"
t = ast.parse(open(T).read())
fns = [n for n in t.body if isinstance(n, ast.FunctionDef) and n.name in ("is_inter_state_supply", "get_source_state_code")]
tns = {"CUSTOM_ADDRESS_FIELDS_DOCTYPES": C.CUSTOM_ADDRESS_FIELDS_DOCTYPES, "SALES_DOCTYPES": C.SALES_DOCTYPES, "frappe": frappe, "is_inward_transaction": lambda d: False}
exec(compile(ast.Module(body=fns, type_ignores=[]), str(T), "exec"), tns)
mod("india_compliance.gst_india.overrides", None)
mod("india_compliance.gst_india.overrides.transaction", is_inter_state_supply=tns["is_inter_state_supply"])
mod("india_compliance.gst_india.utils.itc_claim", apply_period_filter=Any)
sys.modules["india_compliance.gst_india.utils"].get_gst_accounts_by_type = Any
sys.modules["india_compliance.gst_india.constants"] = types.SimpleNamespace(**{k: v for k, v in vars(C).items() if k.isupper()})
mod("india_compliance.gst_india.utils.gstr3b", IC / "india_compliance/gst_india/utils/gstr3b")
inward = importlib.import_module("india_compliance.gst_india.utils.gstr3b.gstr3b_inward_data")
outward = importlib.import_module("india_compliance.gst_india.utils.gstr3b.gstr3b_outward_data")
R = IC / "india_compliance/gst_india/doctype/gstr_3b_report/gstr_3b_report.py"
rt = ast.parse(open(R).read())
cls = next(n for n in rt.body if isinstance(n, ast.ClassDef) and n.name == "GSTR3BReport"); cls.bases = []; cls.decorator_list = []
cls.body = [n for n in cls.body if isinstance(n, ast.FunctionDef) and n.name in ("update_outward_json", "_accumulate_inter_state_supply", "update_inward_json", "_update_eligible_itc_section", "_update_inward_nil_exempt_section")]
fv = next(n for n in rt.body if isinstance(n, ast.FunctionDef) and n.name == "format_values")
rns = {k: getattr(outward, k) for k in ("GSTR1_FIELD_MAP", "INTER_STATE_SECTION_MAP", "OUTWARD_CATEGORY_MAP", "OUTWARD_INTER_STATE_FIELD", "OUTWARD_SECTION_TAX_FIELDS", "OUTWARD_SUB_CATEGORY_MAP")}
rns.update({k: getattr(inward, k) for k in ("INWARD_ITC_SECTION_MAP", "INWARD_NIL_EXEMPT_SECTION_MAP", "ITC_AMOUNT_KEYS")})
rns["flt"] = frappe.utils.flt
exec(compile(ast.fix_missing_locations(ast.Module(body=[cls, fv], type_ignores=[])), str(R), "exec"), rns)
TEMPLATE = json.load(open(IC / "india_compliance/gst_india/doctype/gstr_3b_report/gstr_3b_report_template.json"))
frappe.get_cached_doc = lambda *a: _dict(gst_uom_map=[])

O = object.__new__(outward.GSTR3BOutwardInvoices)
I = object.__new__(inward.GSTR3BInwardInvoices); I.gst_settings = _dict(gst_uom_map=[])
random.seed(41)
GSTINS = ["29AABCR1718E1ZL", "33AABCR1718E1ZJ", "27AAPFU0939F1ZV", ""]
POS = ["33-Tamil Nadu", "29-Karnataka", "27-Maharashtra", "96-Other Countries"]
def amt(): return random.choice([round(random.uniform(1, 99999), 2), 1000.0, 0.125])
V = []
for case in range(200):
    sales, purch = [], []
    for n in range(random.randint(0, 8)):
        cat = random.choice(["Registered Regular", "Unregistered", "Registered Composition", "UIN Holders", "SEZ", "Overseas"])
        pos = random.choice(POS); ecom = random.choice(["", "", "29AABCE1234F1ZT"]); rc = int(random.random() < .15)
        for k in range(random.randint(1, 3)):
            tv = amt(); r = random.choice([0, 5, 12, 18]); treat = random.choice(["Taxable", "Taxable", "Nil-Rated", "Exempted", "Non-GST", "Zero-Rated"])
            inter = pos[:2] != "33"; tax = 0 if treat in ("Nil-Rated", "Exempted", "Non-GST") else tv * r / 100
            sales.append(dict(invoice_no=f"SINV-{n}", posting_date="2026-11-10", gst_category=cat, place_of_supply=pos, ecommerce_gstin=ecom,
                is_reverse_charge=rc, gst_treatment=treat, gst_rate=r if tax and random.random() > .1 else 0, taxable_value=tv, igst_amount=tax if inter else 0,
                cgst_amount=0 if inter else tax / 2, sgst_amount=0 if inter else tax / 2, total_cess_amount=random.choice([0, 1.5]), company_gstin="33AAACI1195H1ZT"))
    for n in range(random.randint(0, 8)):
        cat = random.choice(["Registered Regular", "Registered Composition", "Unregistered", "Overseas", "SEZ"])
        pos = random.choice(POS[:3]); rc = int(random.random() < .25)
        itc = random.choice(["All Other ITC", "ITC on Reverse Charge", "Import Of Goods", "Import Of Service"])
        reason = random.choice(["", "", "Ineligible As Per Section 17(5)", "ITC restricted due to PoS rules", "Others"])
        for k in range(random.randint(1, 3)):
            tv = amt(); r = random.choice([0, 5, 18]); treat = random.choice(["Taxable", "Taxable", "Nil-Rated", "Exempted", "Non-GST"])
            inter = pos[:2] != "33"; tax = 0 if treat != "Taxable" else tv * r / 100; cess = random.choice([0, 2.0])
            purch.append(dict(voucher_type="Purchase Invoice", voucher_no=f"PINV-{n}", posting_date="2026-11-12", itc_classification=itc,
                ineligibility_reason=reason, place_of_supply=pos, gst_category=cat, company_gstin="33AAACI1195H1ZT", supplier_gstin=random.choice(GSTINS),
                is_reverse_charge=rc, is_ineligible_for_itc=int(random.random() < .2), item_code=f"I{k}", gst_treatment=treat,
                gst_hsn_code=random.choice(["998314", "61149090"]), uom=random.choice(["Nos", "BOX", "xyz"]), qty=1, gst_rate=r, taxable_value=tv,
                cgst_amount=0 if inter else tax / 2, sgst_amount=0 if inter else tax / 2, igst_amount=tax if inter else 0, cess_amount=cess,
                total_tax=tax + cess, total_amount=tv + tax + cess))
    adv_r = [dict(name=f"PE-{i}", party="C", posting_date="2026-11-03", place_of_supply=random.choice(POS[:3]), taxable_value=amt(),
                  tax_amount=0, cess_amount=0, company_gstin="33AAACI1195H1ZT") for i in range(random.randint(0, 2))]
    for a in adv_r: a["tax_amount"] = round(a["taxable_value"] * 0.18, 2)
    out_rows = O.get_processed_invoices("Sales Invoice", [_dict(copy.deepcopy(r)) for r in sales])
    rcm = [_dict({**copy.deepcopy(r), "invoice_no": r["voucher_no"], "total_cess_amount": r["cess_amount"]}) for r in purch if r["is_reverse_charge"]]
    out_rows += O.get_processed_invoices("Purchase Invoice", rcm)
    out_rows += O.get_advance_adjustment_rows([_dict({**r, "invoice_no": r["name"], "customer_name": r["party"]}) for r in adv_r], 1)
    rep = rns["GSTR3BReport"](); rep.report_dict = copy.deepcopy(TEMPLATE)
    rep.update_outward_json(O.get_invoice_wise_data(out_rows))
    isd, je = [], []
    for n in range(random.randint(0, 3)):
        for k in range(random.randint(1, 2)):
            tv = amt(); t = tv * 0.18
            isd.append(dict(voucher_type="ISD Recipient Invoice", voucher_no=f"ISD-{n}", posting_date="2026-11-20", itc_classification="Input Service Distributor",
                company_gstin="33AAACI1195H1ZT", is_ineligible_for_itc=int(random.random() < .3), item_code=f"I{k}", gst_hsn_code=None,
                taxable_value=tv, cgst_amount=0, sgst_amount=0, igst_amount=t, cess_amount=0, total_tax=t, total_amount=tv + t, ineligibility_reason=""))
    for n in range(random.randint(0, 3)):
        vt = random.choice(["Reversal Of ITC", "Reclaim of ITC Reversal"]); a = amt()
        je.append(dict(voucher_type="Journal Entry", ineligibility_type=vt, voucher_no=f"JV-{n}", posting_date="2026-11-25",
            ineligibility_reason=random.choice(["", "Others", "Ineligible As Per Section 17(5)"]), cgst_amount=a / 2, sgst_amount=a / 2, igst_amount=0, cess_amount=0,
            taxable_value=0, total_tax=a, total_amount=a))
    inw = I.get_processed_invoices("Purchase Invoice", [_dict(copy.deepcopy(r)) for r in purch])
    inw += I.get_processed_invoices("Journal Entry", [_dict(copy.deepcopy(r)) for r in je])
    inw += I.get_processed_invoices("ISD Recipient Invoice", [_dict(copy.deepcopy(r)) for r in isd])
    rep.update_inward_json(I.get_invoice_wise_data(inw))
    V.append({"sales": sales, "purchases": purch, "je": je, "isd": isd, "advances_received": adv_r, "report": rns["format_values"](rep.report_dict)})
json.dump(V, open(ROOT / "test" / "gstr3b-vectors.json", "w"), default=str)
print(len(V))
