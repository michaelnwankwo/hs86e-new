import Link from "next/link";
import { AccountForm } from "@/components/account/AccountForm";
import { CustomerAccountProvider } from "@/components/account/CustomerAccountContext";

export default function LoginPage() {
  return (
    <CustomerAccountProvider>
      <>
        <div className="w-full">
          <div className="w-full max-w-md space-y-4">
            <AccountForm mode="login" />
            <p className="text-center text-sm text-ink-muted">
              New here?{" "}
              <Link className="text-gold underline" href="/signup">
                Create an account
              </Link>
            </p>
          </div>
        </div>
      </>
    </CustomerAccountProvider>
  );
}
