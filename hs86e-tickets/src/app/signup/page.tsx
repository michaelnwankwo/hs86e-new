import Link from "next/link";
import { AccountForm } from "@/components/account/AccountForm";
import { CustomerAccountProvider } from "@/components/account/CustomerAccountContext";

export default function SignupPage() {
  return (
    <CustomerAccountProvider>
      <>
        <div className="w-full">
          <div className="w-full max-w-md space-y-4">
            <AccountForm mode="signup" />
            <p className="text-center text-sm text-ink-muted">
              Already have an account?{" "}
              <Link className="text-gold underline" href="/login">
                Sign in
              </Link>
            </p>
          </div>
        </div>
      </>
    </CustomerAccountProvider>
  );
}
