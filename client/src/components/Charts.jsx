import React from "react";
import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer } from "recharts";

export default function Charts({ forecast }) {
  const data = [
    { name: "Forecasted Sales", value: forecast || 0 },
    { name: "Remaining Capacity", value: 100 - (forecast || 0) }
  ];

  const COLORS = ["#8A2BE2", "#E0E0E0"];

  return (
    <div>
      <h2>Forecast Analytics</h2>
      <ResponsiveContainer width="100%" height={200}>
        <PieChart>
          <Pie data={data} dataKey="value" innerRadius={60} outerRadius={80} label>
            {data.map((entry, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
          </Pie>
          <Tooltip />
        </PieChart>
      </ResponsiveContainer>
    </div>
  );
}
